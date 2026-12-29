'use strict';
// Local, disposable activity log. Never use it to decide which documents to
// remove, or whether it is safe to eject. Those decisions belong to the VFS
// and the library's durable catalog/deletion journal.
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { seal, unlock, saveJson } = require('./library');
const MAX_RECENT = 50;

function describe(name, meta) {
  const parts = meta.blocks.length;
  return {
    id:
      'file:' +
      createHash('sha256')
        .update(JSON.stringify([name, meta.time, meta.blocks[0]?.id]))
        .digest('hex'),
    type: parts ? 'done' : 'empty',
    name,
    total: meta.size,
    done: meta.size,
    at: meta.time,
    parts,
    encrypted: !!meta.sealed,
    original: meta.original,
    previous: !!meta.previous,
    message: meta.blocks[0]?.id,
  };
}

// Do not rescan the catalog on progress notifications or queue heartbeats.
function summarize(items) {
  const stats = { files: 0, dirs: 0, bytes: 0 };
  const recent = [];
  for (const [name, meta] of items) {
    if (name === '/') continue;
    if (meta.directory) {
      stats.dirs++;
      continue;
    }
    stats.files++;
    stats.bytes += meta.size;
    if (recent.length === 3 && meta.time <= recent[2].at) continue;
    recent.push(describe(name, meta));
    recent.sort((a, b) => b.at - a.at);
    if (recent.length > 3) recent.pop();
  }
  return { stats, recent };
}

class Activity {
  constructor(file, key, changed = () => {}) {
    this.file = file;
    this.key = key;
    this.changed = changed;
    this.pending = [];
    this.history = [];
    this.failures = new Map();
    this.samples = new Map();
    this.savedAt = 0;
    this.problem = '';
    if (!fs.existsSync(file)) return;
    try {
      const box = JSON.parse(fs.readFileSync(file, 'utf8')).box;
      const raw = JSON.parse(unlock(Buffer.from(box, 'base64'), key).toString('utf8'));
      if (raw.v !== 1 || !Array.isArray(raw.pending) || !Array.isArray(raw.history)) throw Error();
      this.history = raw.history.slice(0, MAX_RECENT);
      this.pending = raw.pending;
    } catch {
      this.problem = 'Не удалось прочитать историю на этом Mac. Каталог диска хранится отдельно.';
    }
  }

  persist() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      const bytes = Buffer.from(
        JSON.stringify({ v: 1, pending: this.pending, history: this.history }),
      );
      saveJson(this.file, { box: seal(bytes, this.key).toString('base64') });
      this.problem = '';
    } catch {
      this.problem = 'Не удалось сохранить историю на этом Mac. Проверьте свободное место.';
      this.changed();
    }
  }

  schedule() {
    if (!this.timer) {
      this.timer = setTimeout(() => this.persist(), 100);
      this.timer.unref();
    }
    this.changed();
  }

  clear() {
    this.history = [];
    this.persist();
    if (this.problem) throw Error(this.problem);
  }

  close() {
    if (this.timer) this.persist();
  }

  // Recover only entries that the real local journal or the server confirms.
  // An interrupted write to this log must not create a permanent phantom job.
  restore(lib) {
    const dirty = new Set([...(lib.revisions || []), lib.rev]);
    const retain = [];
    for (const op of this.pending) {
      if (lib.dirty && dirty.has(op.rev) && !op.committed) {
        retain.push(op);
      } else if (op.kind === 'remove' && op.ids.some((id) => lib.pending.has(id))) {
        op.committed = true;
        op.ids = op.ids.filter((id) => lib.pending.has(id));
        retain.push(op);
      } else if (op.rev === lib.base && op.kind !== 'remove' && this.matches(op, lib.items)) {
        this.finish(op, Date.now());
      }
    }
    if (this.pending.length || retain.length) this.schedule();
    this.pending = retain;
    if (!lib.dirty) this.savedAt = Date.now();
  }

  matches(op, items) {
    if (op.kind === 'remove') return !items.has(op.name) || op.ids.length > 0;
    const node = items.get(op.name);
    return (
      node && (op.folder ? node.directory : !node.directory && node.blocks[0]?.id === op.message)
    );
  }

  finish(op, now) {
    const type =
      op.kind === 'remove'
        ? op.shared
          ? 'shared'
          : 'deleted'
        : op.kind === 'move'
          ? 'moved'
          : op.kind === 'copy'
            ? 'copied'
            : op.overwritten
              ? 'replaced'
              : op.parts
                ? 'done'
                : 'empty';
    // Keep the receipt, not a URL or the full list of block IDs.
    const { kind, rev, ids, committed, overwritten, ...row } = op;
    this.history.unshift({ ...row, type, at: now });
    this.history.length = Math.min(MAX_RECENT, this.history.length);
  }

  event(event, data) {
    const now = Date.now();
    if (event === 'commit') {
      const published = new Set(data.revisions || []);
      published.add(data.rev);
      this.savedAt = now;
      this.pending = this.pending.filter((op) => {
        if (!published.has(op.rev)) return true;
        op.committed = true;
        if (op.kind === 'remove' && op.ids.length) return true;
        if (!data.items || this.matches(op, data.items)) this.finish(op, now);
        return false;
      });
    } else if (event === 'deleted') {
      const removed = new Set(data.ids);
      this.pending = this.pending.filter((op) => {
        if (op.kind !== 'remove' || !op.committed || !op.ids.length) return true;
        op.ids = op.ids.filter((id) => !removed.has(id));
        if (op.ids.length) return true;
        this.finish(op, now);
        return false;
      });
    } else if (['write', 'remove', 'move', 'copy'].includes(event)) {
      const {
        name,
        rev,
        operationId,
        size,
        ids = [],
        blocks,
        overwritten,
        shared,
        sharedPath,
        sealed,
        original,
        directory,
        from,
      } = data;
      const prior = this.history.find((r) => r.name === (from || name));
      this.pending.push({
        id: operationId || randomUUID(),
        name,
        rev,
        kind: event,
        at: now,
        total: size || 0,
        done: size || 0,
        parts: blocks,
        folder: !!directory,
        encrypted: !!sealed,
        original,
        shared: !!shared,
        sharedPath,
        overwritten: !!overwritten,
        previous: !!overwritten || !!data.previous || !!prior?.previous,
        message: event === 'remove' ? undefined : ids[0],
        ids: event === 'remove' ? [...ids] : [],
      });
    } else return;
    this.schedule();
  }

  transfer(event, item) {
    if (event !== 'start') this.samples.delete(item.id);
    if (event === 'success') {
      const op = this.pending.find((x) => x.id === item.id);
      if (op) op.queueId = item.queueId;
    }
    if (event === 'failure')
      this.failures.set(item.name, {
        id: item.id,
        error: item.error || 'Не удалось отправить файл. Повторим автоматически.',
        attempt: item.attempt,
        total: item.total,
        done: item.done,
        at: Date.now(),
      });
    else this.failures.delete(item.name);
    this.changed();
  }

  // Attach speed to a single attempt, never carry a sample across a retry.
  sample(item, now) {
    const start = item.startedAt || now;
    const sample = this.samples.get(item.id) || { at: start, done: 0, progressAt: start };
    if (item.done > sample.done) sample.progressAt = now;
    const elapsed = now - sample.at;
    if (elapsed >= 600) {
      sample.speed = Math.max(0, Math.round((1000 * (item.done - sample.done)) / elapsed));
      sample.done = item.done;
      sample.at = now;
    }
    this.samples.set(item.id, sample);
    const stalled = now - sample.progressAt >= 20000;
    return { at: start, stalled, speed: stalled ? 0 : sample.speed };
  }

  activity(active, queue, checkedAt, now = Date.now()) {
    const rows = [];
    const names = new Set();
    const saved = new Map();
    for (const item of active) {
      const upload = item.type === 'upload';
      rows.push({
        id: item.id || 'read:' + item.name,
        name: item.name,
        type: item.type,
        done: item.done,
        total: item.total,
        attempt: item.attempt,
        ...(upload ? this.sample(item, now) : { at: now }),
      });
      if (upload) names.add(item.name);
    }
    for (const op of this.pending) {
      // Never let an older VFS queue snapshot demote a confirmed upload.
      if (op.kind === 'write') saved.set(op.name, op.queueId);
      const { ids, message, rev, kind, committed, overwritten, ...item } = op;
      rows.push({
        ...item,
        operation: kind,
        committed: !!committed,
        type: kind === 'remove' ? 'deleting' : 'saving',
      });
    }
    const present = new Set();
    for (const entry of queue) {
      if (entry.acknowledged) continue;
      present.add(entry.name);
      if (names.has(entry.name)) continue;
      const failure = this.failures.get(entry.name);
      const retrying = !!failure || (!entry.uploading && entry.tries > 0);
      if (
        !retrying &&
        saved.has(entry.name) &&
        (saved.get(entry.name) === entry.id || (!saved.get(entry.name) && entry.uploading))
      )
        continue;
      rows.push({
        name: entry.name,
        type: retrying ? 'retry' : 'waiting',
        total: entry.total,
        done: failure?.done || 0,
        id: entry.id,
        attempt: failure?.attempt || entry.tries || 0,
        at: failure?.at,
        retryAt: entry.retryAt,
        error:
          failure?.error || (retrying ? 'Отправка прервалась. Повторим автоматически.' : undefined),
      });
    }
    for (const [name, failure] of this.failures) {
      if (present.has(name) || names.has(name)) continue;
      if (checkedAt > failure.at) this.failures.delete(name);
      else rows.push({ ...failure, name, type: 'retry' });
    }
    return rows;
  }

  catalog(lib) {
    if (this.revision !== lib.rev || this.items !== lib.items) {
      this.summary = summarize(lib.items);
      this.revision = lib.rev;
      this.items = lib.items;
    }
    return this.summary;
  }

  validMessage(lib, row) {
    const msg = row.message;
    if (!Number.isSafeInteger(msg) || msg <= 0 || lib.pending.has(msg)) return false;
    const node = lib.items.get(row.name);
    return node?.blocks?.[0]?.id === msg;
  }

  view(lib) {
    const { stats, recent } = this.catalog(lib);
    const expose = (row) => {
      const { message, ...entry } = row;
      return {
        ...entry,
        canOpen: this.validMessage(lib, row),
        canReveal: this.canReveal(lib, row),
      };
    };
    return {
      stats,
      history: this.history.map(expose),
      recentFiles: lib.dirty ? [] : recent.map(expose),
    };
  }

  receipt(lib, id) {
    return (
      this.history.find((r) => r.id === id) ||
      (!lib.dirty && this.catalog(lib).recent.find((r) => r.id === id))
    );
  }
  canReveal(lib, row) {
    if (!row || row.type === 'deleted' || row.type === 'shared') return false;
    const item = lib.items.get(row.name);
    return (
      !!item &&
      (item.directory
        ? !!row.folder
        : !row.folder && (row.message ? this.validMessage(lib, row) : !item.size && !row.total))
    );
  }
  reveal(lib, id) {
    const row = this.receipt(lib, id);
    if (!this.canReveal(lib, row)) throw Error('Файл больше не доступен по этому пути.');
    return row.name.slice(1);
  }
  message(lib, id) {
    const row = this.receipt(lib, id);
    if (!row || !this.validMessage(lib, row))
      throw Error('Сообщение недоступно. Проверьте файл на диске.');
    return row.message;
  }
}
module.exports = { Activity };
