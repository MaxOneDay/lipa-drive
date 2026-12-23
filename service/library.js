'use strict';
const fs = require('node:fs');
const { randomBytes, createHash, createCipheriv, createDecipheriv, scrypt } = require('node:crypto');
const { attachment } = require('./names');
const { promisify } = require('node:util');
const CHUNK = 24 * 1024 * 1024;
const hash = (data) => createHash('sha256').update(data).digest('hex');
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
          !/^[0-9a-f]{64}$/.test(b.digest),
      ) ||
      v.size !== v.blocks.reduce((n, b) => n + b.n, 0)
    )
      throw Error('Повреждён список фрагментов.');
  }
  return items;
}
class Library {
  constructor(cloud, file, changed) {
    this.cloud = cloud;
    this.file = file;
    this.changed = changed;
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
    this.recent = null;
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
      pending: [...this.pending.values()],
    });
  }
  async refresh(initial = false) {
    if (this.dirty || this.saving) throw Error('Дождитесь сохранения изменений.');
    const local =
      initial && fs.existsSync(this.file)
        ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
        : this.snapshot();
    const remote = await this.cloud.latest();
    if (this.dirty || this.saving) return;
    if (local.dirty && remote && remote.rev !== local.base && remote.rev !== local.rev)
      throw Error('Список файлов изменился на другом устройстве. Локальная копия сохранена.');
    if (!remote && local.base && local.base !== 'empty')
      throw Error('Не удалось найти каталог в Telegram. Проверьте канал.');
    const selected = local.dirty || !remote ? local : remote;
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
    this.vault = selected.vault || null;
    this.encrypted = !!selected.encrypted;
    if (this.key && hash(this.key) !== this.vault?.check) this.key = null;
    this.store();
    if (this.dirty || this.pending.size) this.schedule();
    this.changed();
  }
  async setEncryption(enabled, password) {
    if (enabled && !this.key) {
      if (!password || password.length < 8) throw Error('Минимальная длина пароля — 8 символов.');
      const salt = this.vault?.salt || randomBytes(16).toString('hex');
      const key = await derive(password, salt);
      if (this.vault && hash(key) !== this.vault.check) throw Error('Неверный пароль шифрования.');
      this.vault = { salt, check: hash(key) };
      this.key = key;
    }
    this.encrypted = !!enabled;
    this.touch();
  }
  schedule(delay = this.pending.size ? 0 : 4000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(() => {}), delay);
    this.timer.unref();
  }
  touch() {
    this.rev = randomBytes(16).toString('hex');
    this.dirty = true;
    this.store();
    this.schedule();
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
      for (const node of validate(remote).values()) for (const b of node.blocks || []) live.add(b.id);
      if (group.some((b) => live.has(b.id)))
        throw Error('Обнаружен конфликт ссылок. Удаление остановлено.');
      await this.cloud.deleteBlocks(group);
      for (const entry of group) {
        this.pending.delete(entry.id);
        if (this.recent?.id === entry.id) this.recent = null;
      }
      this.store();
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
    const data = Buffer.from(JSON.stringify(this.snapshot()));
    this.saving = (async () => {
      if (data.length > 32 * 1024 * 1024) throw Error('Каталог превышает 32 МБ.');
      const remote = await this.cloud.latest();
      const last = remote?.rev || 'empty';
      if (last !== this.base && last !== rev)
        throw Error('Обнаружен конфликт двух копий каталога. Локальные изменения сохранены.');
      if (last !== rev) await this.cloud.put(data, true);
      this.base = rev;
      this.error = '';
      this.dirty = this.rev !== rev;
      this.store();
      await this.clearDeleted(rev);
    })();
    this.changed();
    try {
      await this.saving;
    } catch (e) {
      this.error = e.message?.startsWith('Обнаружен')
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
    this.touch();
  }
  remove(path) {
    if (path === '/') throw failure(403);
    if (!this.items.has(path)) throw failure(404);
    const previous = this.items;
    const pending = this.pending;
    const { rev, dirty } = this;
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
    try {
      this.touch();
    } catch (e) {
      Object.assign(this, { items: previous, pending, rev, dirty });
      throw e;
    }
  }
  relocate(from, to, copy, overwrite) {
    if (!this.items.has(from)) throw failure(404);
    if (from === '/' || to === '/' || under(to, from) || under(from, to)) throw failure(403);
    if (!this.items.get(parent(to))?.directory) throw failure(409);
    if (!overwrite && this.items.has(to)) throw failure(412);
    const next = new Map(this.items);
    for (const [k, v] of this.items) {
      if (under(k, to)) next.delete(k);
      if (under(k, from)) {
        if (!copy) next.delete(k);
        next.set(to + k.slice(from.length), v);
      }
    }
    this.items = next;
    this.touch();
  }
  async write(path, source, expected, progress) {
    if (!this.items.get(parent(path))?.directory || this.items.get(path)?.directory) throw failure(409);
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
      const id = await this.cloud.put(encoded, false, label);
      blocks.push({ id, n: count, digest: hash(encoded), named: !!label });
      size += count;
      count = 0;
      bytes = [];
      progress(size);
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
    if (this.items.get(path) !== old || !this.items.get(parent(path))?.directory) throw failure(409);
    this.items.set(path, { size, blocks, time: Date.now(), sealed: !!key });
    this.touch();
  }
  async *read(meta, start, end) {
    if (meta.sealed && !this.key) throw failure(423);
    let offset = 0;
    for (const block of meta.blocks) {
      if (offset > end) break;
      if (offset + block.n > start) {
        if (this.recent?.id !== block.id && !this.downloads.has(block.id)) {
          this.downloads.set(
            block.id,
            this.cloud.get(block.id).finally(() => this.downloads.delete(block.id)),
          );
        }
        const data =
          this.recent?.id === block.id ? this.recent.data : await this.downloads.get(block.id);
        if (!Buffer.isBuffer(data) || hash(data) !== block.digest) throw failure(502);
        this.recent = { id: block.id, data };
        clearTimeout(this.eviction);
        this.eviction = setTimeout(() => {
          this.recent = null;
        }, 30000);
        this.eviction.unref();
        const plain = meta.sealed ? unlock(data, this.key) : data;
        if (plain.length !== block.n) throw failure(502);
        yield plain.subarray(Math.max(0, start - offset), end - offset + 1);
      }
      offset += block.n;
    }
  }
}
module.exports = { Library, CHUNK, clean, parent, saveJson, seal, unlock, failure };
