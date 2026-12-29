'use strict';
const fs = require('node:fs');
const {
  randomBytes,
  createHash,
  createCipheriv,
  createDecipheriv,
  scrypt,
} = require('node:crypto');
const { attachment } = require('./names');
const { promisify } = require('node:util');
const CHUNK = 24 * 1024 * 1024;
const PAGE = 2 * 1024 * 1024;
const CACHE_LIMIT = 32 * 1024 * 1024;
const CATALOG_LIMIT = 32 * 1024 * 1024;
const hash = (data) => createHash('sha256').update(data).digest('hex');
const pageHash = (data) => createHash('sha256').update(data).digest('base64');
function pageHashes(data) {
  const pages = [];
  for (let i = 0; i < data.length; i += PAGE) pages.push(pageHash(data.subarray(i, i + PAGE)));
  return pages;
}
function catalogBytes(snapshot) {
  let data = Buffer.from(JSON.stringify(snapshot));
  // Page checksums are a read optimization. Old clients and compact snapshots
  // still verify the original whole-document checksum.
  if (data.length > CATALOG_LIMIT)
    data = Buffer.from(JSON.stringify(snapshot, (k, v) => (k === 'pages' ? undefined : v)));
  if (data.length > CATALOG_LIMIT) throw Error('Каталог превышает 32 МБ.');
  return data;
}
const failure = (status, message) => Object.assign(Error(message), { status });
const clean = (name) => '/' + name.normalize('NFC').split('/').filter(Boolean).join('/');
const parent = (name) => name.slice(0, name.lastIndexOf('/')) || '/';
const under = (name, dir) => name === dir || name.startsWith(dir + '/');
const folder = () => ({ directory: true, time: Date.now() });
function saveJson(file, obj) {
  fs.writeFileSync(file + '.new', JSON.stringify(obj), { mode: 0o600, flush: true });
  fs.renameSync(file + '.new', file);
}
function seal(bytes, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update(bytes), c.final(), c.getAuthTag()]);
}
function unlock(bytes, key) {
  const c = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  c.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([c.update(bytes.subarray(12, -16)), c.final()]);
}
async function derive(password, salt) {
  return promisify(scrypt)(password, Buffer.from(salt, 'hex'), 32, {
    N: 65536,
    r: 8,
    p: 1,
    maxmem: 96 * 1024 * 1024,
  });
}
function validate(obj) {
  if (obj?.schema !== 1 || !Array.isArray(obj.items) || typeof obj.rev !== 'string')
    throw Error('Неизвестный формат каталога.');
  const items = new Map(obj.items);
  if (!items.get('/')?.directory) throw Error('В каталоге отсутствует корневая папка.');
  for (const [k, v] of items) {
    if (
      k !== clean(k) ||
      /(^|\/)\.{1,2}(\/|$)|[\0-\x1f]/.test(k) ||
      !items.get(parent(k))?.directory ||
      !Number.isSafeInteger(v.time)
    )
      throw Error('Не удалось проверить структуру папок.');
    if (v.directory) continue;
    if (
      !Array.isArray(v.blocks) ||
      v.blocks.some(
        (b) =>
          !Number.isSafeInteger(b.id) ||
          b.id <= 0 ||
          !Number.isSafeInteger(b.n) ||
          b.n <= 0 ||
          b.n > CHUNK ||
          (b.pages !== undefined &&
            (!Array.isArray(b.pages) ||
              b.pages.length !== Math.ceil(b.n / PAGE) ||
              b.pages.some((p) => typeof p !== 'string' || !/^[a-zA-Z0-9+/]{43}=$/.test(p)))) ||
          !/^[0-9a-f]{64}$/.test(b.digest),
      ) ||
      v.size !== v.blocks.reduce((n, b) => n + b.n, 0)
    )
      throw Error('Повреждён список фрагментов.');
  }
  return items;
}
function describe(items, name) {
  const node = items.get(name);
  const ids = new Set();
  let size = 0;
  const include = (item) => {
    if (item.directory) return;
    size += item.size;
    for (const block of item.blocks) ids.add(block.id);
  };
  if (node.directory) {
    for (const [file, item] of items) if (under(file, name)) include(item);
  } else include(node);
  return {
    name,
    size,
    blocks: ids.size,
    ids: [...ids],
    directory: !!node.directory,
    previous: !!node.previous,
    sealed: !!node.sealed,
    overwritten: false,
    shared: false,
    sharedPath: '',
    ...(!node.sealed && typeof node.original === 'string' ? { original: node.original } : {}),
  };
}
class Library {
  constructor(cloud, file, changed, onEvent = () => {}) {
    this.cloud = cloud;
    this.file = file;
    this.changed = changed;
    this.onEvent = onEvent;
    this.revisions = [];
    this.items = new Map([['/', folder()]]);
    this.rev = 'empty';
    this.base = 'empty';
    this.saving = false;
    this.dirty = false;
    this.error = '';
    this.key = null;
    this.vault = null;
    this.encrypted = false;
    this.downloads = new Map();
    this.pending = new Map();
    this.cache = new Map();
    this.cachedBytes = 0;
  }
  snapshot() {
    return {
      schema: 1,
      items: [...this.items],
      rev: this.rev,
      vault: this.vault,
      encrypted: this.encrypted,
    };
  }
  store() {
    // Only this Mac's local deletion journal is authoritative. Never execute
    // a queue from a catalog supplied by Telegram.
    saveJson(this.file, {
      ...this.snapshot(),
      base: this.base,
      dirty: this.dirty,
      revisions: this.revisions,
      pending: [...this.pending.values()],
    });
  }
  async refresh(initial = false) {
    if (this.dirty || this.saving) throw Error('Дождитесь сохранения изменений.');
    const before = this.rev;
    const local =
      initial && fs.existsSync(this.file)
        ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
        : this.snapshot();
    const remote = await this.cloud.latest();
    if (this.rev !== before || this.dirty || this.saving) return;
    // An earlier flush may have reached Telegram before its reply was lost.
    // Accept only an exact prefix from this Mac's durable mutation journal.
    const revisions = !local.dirty
      ? []
      : Array.isArray(local.revisions) && local.revisions.at(-1) === local.rev
        ? local.revisions
        : [local.rev];
    const confirmed = remote ? revisions.indexOf(remote.rev) + 1 : 0;
    if (local.dirty && remote && remote.rev !== local.base && !confirmed)
      throw Error('Список файлов изменился на другом устройстве. Локальная копия сохранена.');
    if (!remote && local.base && local.base !== 'empty')
      throw Error('Не удалось найти каталог в Telegram. Проверьте канал.');
    const selected = local.dirty || !remote ? local : remote;
    const acknowledged = confirmed ? validate(remote) : null;
    this.items = validate(selected);
    if (initial && local.pending) {
      for (const entry of local.pending) {
        if (
          !Number.isSafeInteger(entry?.id) ||
          entry.id <= 0 ||
          !Number.isSafeInteger(entry.size) ||
          entry.size <= 0 ||
          entry.size > CHUNK + 28
        )
          throw Error('Повреждена локальная очередь удаления.');
        this.pending.set(entry.id, entry);
      }
    }
    this.protectCopies();
    this.rev = selected.rev;
    this.base = remote?.rev || 'empty';
    this.dirty = !!local.dirty && this.rev !== this.base;
    this.revisions = revisions.slice(confirmed);
    this.vault = selected.vault || null;
    this.encrypted = !!selected.encrypted;
    if (this.key && hash(this.key) !== this.vault?.check) this.key = null;
    this.store();
    if (acknowledged)
      this.onEvent('commit', {
        rev: remote.rev,
        revisions: revisions.slice(0, confirmed),
        items: acknowledged,
      });
    if (this.dirty || this.pending.size) this.schedule();
    this.changed();
  }
  async setEncryption(enabled, password) {
    const { key: oldKey, vault, encrypted } = this;
    if (enabled && !this.key) {
      if (!password || password.length < 8) throw Error('Минимальная длина пароля — 8 символов.');
      const salt = this.vault?.salt || randomBytes(16).toString('hex');
      const key = await derive(password, salt);
      if (this.vault && hash(key) !== this.vault.check) throw Error('Неверный пароль шифрования.');
      this.vault = { salt, check: hash(key) };
      this.key = key;
    }
    this.encrypted = !!enabled;
    try {
      this.touch();
    } catch (e) {
      Object.assign(this, { key: oldKey, vault, encrypted });
      throw e;
    }
  }
  schedule(delay = this.pending.size ? 0 : 4000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(() => {}), delay);
    this.timer.unref();
  }
  touch(event, data) {
    const { rev, dirty } = this;
    this.rev = randomBytes(16).toString('hex');
    this.dirty = true;
    this.revisions.push(this.rev);
    try {
      this.store();
    } catch (e) {
      this.revisions.pop();
      Object.assign(this, { rev, dirty });
      throw e;
    }
    this.schedule();
    if (event) this.onEvent(event, { ...data, rev: this.rev });
    this.changed();
  }
  protectCopies() {
    if (!this.pending.size) return;
    for (const node of this.items.values()) {
      for (const block of node.blocks || []) this.pending.delete(block.id);
    }
  }
  async clearDeleted(rev) {
    if (!this.pending.size || this.rev !== rev || this.dirty) return;
    this.protectCopies();
    const batch = [...this.pending.values()];
    for (let offset = 0; offset < batch.length; offset += 50) {
      const group = batch.slice(offset, offset + 50);
      // Re-check the latest published catalog before destructive work,
      // including after a restart or a lost upload acknowledgement.
      const remote = await this.cloud.latest();
      if (this.rev !== rev || this.dirty) return;
      if (!remote || remote.rev !== rev)
        throw Error('Обнаружен конфликт версий. Удаление остановлено.');
      const live = new Set();
      for (const node of validate(remote).values())
        for (const b of node.blocks || []) live.add(b.id);
      if (group.some((b) => live.has(b.id)))
        throw Error('Обнаружен конфликт ссылок. Удаление остановлено.');
      await this.cloud.deleteBlocks(group);
      for (const entry of group) {
        this.pending.delete(entry.id);
        this.clearCache(entry.id);
      }
      try {
        this.store();
      } catch (e) {
        for (const entry of group) this.pending.set(entry.id, entry);
        throw e;
      }
      this.onEvent('deleted', { rev, ids: group.map((entry) => entry.id) });
      this.changed();
    }
  }
  async flush() {
    if (this.saving) {
      await this.saving;
      return this.flush();
    }
    if (!this.dirty && !this.pending.size) return;
    clearTimeout(this.timer);
    const rev = this.rev;
    const revisions = this.revisions.slice();
    this.saving = (async () => {
      const snapshot = this.snapshot();
      const data = catalogBytes(snapshot);
      const remote = await this.cloud.latest();
      const last = remote?.rev || 'empty';
      if (last !== this.base && last !== rev) {
        const confirmed = revisions.indexOf(last) + 1;
        if (!confirmed)
          throw Error('Обнаружен конфликт двух копий каталога. Локальные изменения сохранены.');
        const items = validate(remote);
        this.onEvent('commit', { rev: last, revisions: revisions.splice(0, confirmed), items });
        this.base = last;
        this.revisions.splice(0, confirmed);
      }
      if (last !== rev) await this.cloud.put(data, true);
      this.base = rev;
      this.error = '';
      this.dirty = this.rev !== rev;
      this.revisions.splice(0, revisions.length);
      try {
        this.store();
      } catch (e) {
        this.dirty = true;
        this.revisions = revisions.concat(this.revisions);
        throw e;
      }
      if (revisions.length)
        this.onEvent('commit', { rev, revisions, items: new Map(snapshot.items) });
      await this.clearDeleted(rev);
    })();
    this.changed();
    try {
      await this.saving;
    } catch (e) {
      this.error =
        e.message?.startsWith('Обнаружен') || e.message === 'Каталог превышает 32 МБ.'
          ? e.message
          : !this.dirty && this.pending.size
            ? 'Telegram пока не подтвердил удаление. Повторяем попытку.'
            : 'Каталог пока не сохранён в Telegram. Повторяем попытку.';
      throw e;
    } finally {
      this.saving = false;
      if (this.dirty || this.pending.size) this.schedule(this.error ? 30000 : undefined);
      this.changed();
    }
  }
  mkdir(path) {
    if (this.items.has(path)) throw failure(405);
    if (!this.items.get(parent(path))?.directory) throw failure(409);
    this.items.set(path, folder());
    try {
      this.touch();
    } catch (e) {
      this.items.delete(path);
      throw e;
    }
  }
  remove(path) {
    if (path === '/') throw failure(403);
    if (!this.items.has(path)) throw failure(404);
    const previous = this.items;
    const pending = this.pending;
    const info = describe(previous, path);
    this.items = new Map(previous);
    this.pending = new Map(pending);
    for (const [k, node] of previous)
      if (under(k, path)) {
        for (const block of node.blocks || []) {
          this.pending.set(block.id, {
            id: block.id,
            size: block.n + (node.sealed ? 28 : 0),
            named: !!block.named,
          });
        }
        this.items.delete(k);
      }
    this.protectCopies();
    const ids = info.ids.filter((id) => this.pending.has(id));
    if (ids.length !== info.blocks) {
      const removed = new Set(info.ids);
      info.shared = true;
      for (const [file, node] of this.items) {
        if (node.blocks?.some((block) => removed.has(block.id))) {
          info.sharedPath = file;
          break;
        }
      }
    }
    try {
      this.touch('remove', { ...info, ids });
    } catch (e) {
      Object.assign(this, { items: previous, pending });
      throw e;
    }
  }
  relocate(from, to, copy, overwrite) {
    if (!this.items.has(from)) throw failure(404);
    if (from === '/' || to === '/' || under(to, from) || under(from, to)) throw failure(403);
    if (!this.items.get(parent(to))?.directory) throw failure(409);
    if (!overwrite && this.items.has(to)) throw failure(412);
    const previous = this.items;
    const next = new Map(previous);
    for (const [k, v] of this.items) {
      if (under(k, to)) next.delete(k);
      if (under(k, from)) {
        if (!copy) next.delete(k);
        next.set(to + k.slice(from.length), v);
      }
    }
    this.items = next;
    try {
      this.touch(copy ? 'copy' : 'move', {
        ...describe(next, to),
        from,
        shared: copy,
        sharedPath: copy ? from : '',
        overwritten: previous.has(to),
      });
    } catch (e) {
      this.items = previous;
      throw e;
    }
  }
  async write(path, source, expected, progress, operationId) {
    if (!this.items.get(parent(path))?.directory || this.items.get(path)?.directory)
      throw failure(409);
    const old = this.items.get(path);
    const key = this.encrypted ? this.key : null;
    if (this.encrypted && !key) throw failure(423);
    const blocks = [];
    let size = 0,
      bytes = [],
      count = 0;
    const push = async (last) => {
      const data = Buffer.concat(bytes, count);
      const encoded = key ? seal(data, key) : data;
      const total =
        expected == null ? (last ? blocks.length + 1 : null) : Math.ceil(Number(expected) / CHUNK);
      const label = key ? undefined : attachment(path, blocks.length, total);
      // GramJS reports the fraction of acknowledged parts. Its last callback
      // precedes sendFile and is not an acknowledgement of the document.
      let sent = 0,
        accepting = true,
        id;
      try {
        id = await this.cloud.put(encoded, false, label, (fraction) => {
          if (!accepting || !Number.isFinite(fraction) || fraction >= 1 - 1e-9) return;
          const next = Math.floor(count * fraction);
          if (next <= sent) return;
          sent = next;
          progress(size + sent);
        });
      } finally {
        accepting = false;
      }
      const block = { id, n: count, digest: hash(encoded), named: !!label };
      if (!key && count > PAGE) block.pages = pageHashes(encoded);
      blocks.push(block);
      size += count;
      count = 0;
      bytes = [];
      if (!last) progress(size);
    };
    for await (const packet of source) {
      let offset = 0;
      while (offset < packet.length) {
        if (count === CHUNK) await push(false);
        const n = Math.min(CHUNK - count, packet.length - offset);
        bytes.push(packet.subarray(offset, offset + n));
        count += n;
        offset += n;
      }
    }
    if (count) await push(true);
    if ((expected != null && size !== Number(expected)) || source.aborted) throw failure(400);
    if (this.items.get(path) !== old || !this.items.get(parent(path))?.directory)
      throw failure(409);
    const node = { size, blocks, time: Date.now(), sealed: !!key };
    if (old?.blocks?.length || old?.previous) node.previous = true;
    if (!key && size) node.original = attachment(path, 0, 1).name;
    this.items.set(path, node);
    try {
      this.touch('write', { ...describe(this.items, path), overwritten: !!old, operationId });
    } catch (e) {
      if (old) this.items.set(path, old);
      else this.items.delete(path);
      throw e;
    }
    if (size) progress(size);
  }
  clearCache(id) {
    if (id == null) {
      clearTimeout(this.eviction);
      this.downloads.clear();
      this.cache.clear();
      this.cachedBytes = 0;
      return;
    }
    for (const [key, entry] of this.cache) if (entry.id === id) this.evict(key);
    for (const key of this.downloads.keys())
      if (key.startsWith(id + ':')) this.downloads.delete(key);
  }
  evict(key) {
    this.cachedBytes -= this.cache.get(key).data.length;
    this.cache.delete(key);
  }
  async bytes(block, start, end, sealed) {
    // A short range may use aligned pages only when each one has an independent
    // checksum. GCM authentication and legacy blocks require all of the bytes.
    const fullKey = [block.id, 0, block.n, block.digest].join(':');
    const partial =
      !sealed &&
      block.pages &&
      this.cloud.getRange &&
      !this.cache.has(fullKey) &&
      !this.downloads.has(fullKey);
    const first = partial ? Math.floor(start / PAGE) * PAGE : 0;
    const last = partial ? Math.min(block.n, Math.ceil(end / PAGE) * PAGE) : block.n;
    const full = first === 0 && last === block.n;
    const length = last - first + (sealed ? 28 : 0);
    const key = [block.id, first, length, block.digest].join(':');
    let data = this.cache.get(key)?.data;
    if (data) {
      this.cache.delete(key);
      this.cache.set(key, { id: block.id, data });
    } else {
      let request = this.downloads.get(key);
      if (!request) {
        request = full
          ? this.cloud.get(block.id)
          : this.cloud.getRange(block.id, first, length, block.n);
        this.downloads.set(key, request);
      }
      try {
        data = await request;
        if (!Buffer.isBuffer(data) || data.length !== length) throw failure(502);
        if (full) {
          if (hash(data) !== block.digest) throw failure(502);
        } else {
          for (let pos = 0; pos < length; pos += PAGE)
            if (pageHash(data.subarray(pos, pos + PAGE)) !== block.pages[(first + pos) / PAGE])
              throw failure(502);
        }
        // A confirmed delete or shutdown can invalidate an in-flight request.
        if (this.downloads.get(key) === request) {
          this.cache.set(key, { id: block.id, data });
          this.cachedBytes += data.length;
          while (this.cache.size > 64 || this.cachedBytes > CACHE_LIMIT)
            this.evict(this.cache.keys().next().value);
          clearTimeout(this.eviction);
          this.eviction = setTimeout(() => {
            this.cache.clear();
            this.cachedBytes = 0;
          }, 30000);
          this.eviction.unref();
        }
      } finally {
        if (this.downloads.get(key) === request) this.downloads.delete(key);
      }
    }
    const plain = sealed ? unlock(data, this.key) : data;
    return plain.subarray(start - first, end - first);
  }
  async *read(meta, start, end) {
    if (meta.sealed && !this.key) throw failure(423);
    let offset = 0;
    for (const block of meta.blocks) {
      if (offset > end) break;
      if (offset + block.n > start) {
        yield await this.bytes(
          block,
          Math.max(0, start - offset),
          Math.min(block.n, end - offset + 1),
          meta.sealed,
        );
      }
      offset += block.n;
    }
  }
}
module.exports = { Library, CHUNK, PAGE, clean, parent, saveJson, seal, unlock, failure };
