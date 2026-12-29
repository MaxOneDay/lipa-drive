'use strict';
const http = require('node:http');
const { createReadStream } = require('node:fs');
const { createHash, randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { clean, parent, failure } = require('./library');
const metadata = require('./metadata');
const { isFinderInfo } = metadata;
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const id = () => randomBytes(24).toString('hex');
const loopback = '127.0.0.1';
function resource(url) {
  const name = decodeURIComponent(new URL(url, 'http://localhost').pathname);
  if (/[\0-\x1f]|(^|\/)\.{1,2}(\/|$)/.test(name)) throw failure(400);
  return clean(name);
}
function row(name, meta) {
  const url =
    name.split('/').map(encodeURIComponent).join('/') + (meta.directory && name !== '/' ? '/' : '');
  const kind = meta.directory
    ? '<d:resourcetype><d:collection/></d:resourcetype>'
    : '<d:resourcetype/><d:getcontentlength>' +
      meta.size +
      '</d:getcontentlength><d:getcontenttype>application/octet-stream</d:getcontenttype>';
  return (
    '<d:response><d:href>' +
    url +
    '</d:href><d:propstat><d:prop>' +
    kind +
    '<d:getlastmodified>' +
    new Date(meta.time).toUTCString() +
    '</d:getlastmodified><d:getetag>"' +
    meta.time +
    '"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
  );
}
function range(size, value) {
  if (!value) return [0, size - 1];
  const parts = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!parts || (!parts[1] && !parts[2])) throw failure(416);
  const a = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const b = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
  if (a > b || a >= size) throw failure(416);
  return [a, b];
}
function uploadError(e) {
  if (e.status === 423) return 'Сначала разблокируйте шифрование в настройках.';
  if (e.status === 409) return 'Файл или его папка изменились во время отправки.';
  if (e.status === 400) return 'Не удалось прочитать файл целиком.';
  if (e.code === 'ENOSPC') return 'Недостаточно места для записи на Mac.';
  return 'Telegram не подтвердил отправку файла.';
}
class Bridge {
  constructor(library, changed, onTransfer = () => {}) {
    this.onTransfer = onTransfer;
    this.library = library;
    this.changed = changed;
    this.token = id();
    this.active = new Map();
    this.server = http.createServer((req, res) =>
      this.respond(req, res).catch((e) => {
        if (res.headersSent) res.destroy();
        else {
          req.resume();
          res.writeHead(e.status || 503);
          res.end();
        }
      }),
    );
    this.server.requestTimeout = 0;
  }
  async start() {
    await new Promise((ok, fail) => {
      this.server.once('error', fail);
      this.server.listen(0, loopback, ok);
    });
    this.url = 'http://' + loopback + ':' + this.server.address().port + '/';
  }
  async close() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
  async respond(req, res) {
    if (req.headers.authorization !== 'Bearer ' + this.token) throw failure(401);
    const name = resource(req.url),
      lib = this.library,
      method = req.method;
    const local = isFinderInfo(name);
    const meta = local ? await metadata.info(lib, name) : lib.items.get(name);
    const finish = (status, body = '') => {
      res.writeHead(status);
      res.end(body);
    };
    if (method !== 'PUT') req.resume();
    if (method === 'OPTIONS') {
      res.setHeader('DAV', '1');
      res.setHeader('Allow', 'OPTIONS, PROPFIND, HEAD, GET, PUT, MKCOL, MOVE, COPY, DELETE');
      return finish(200);
    }
    if (local && method === 'PUT') {
      if (meta?.directory) throw failure(409);
      await metadata.put(lib, name, req);
      return finish(meta ? 204 : 201);
    }
    if (method === 'MKCOL') {
      if (local) {
        if (meta) throw failure(405);
        await metadata.mkdir(lib, name);
      } else lib.mkdir(name);
      return finish(201);
    }
    if (method === 'PUT') {
      const total = Number(req.headers['content-length']) || 0;
      const queued = this.finder?.queue.find((x) => x.name === name && !x.acknowledged);
      const item = {
        name,
        total,
        done: 0,
        type: 'upload',
        id: id(),
        startedAt: Date.now(),
        queueId: queued?.id,
        attempt: queued ? Math.max(1, queued.tries + (queued.uploading ? 0 : 1)) : 1,
      };
      this.active.set(req, item);
      this.changed();
      try {
        this.onTransfer('start', item);
        await lib.write(
          name,
          req,
          req.headers['content-length'],
          (n) => {
            item.done = n;
            this.changed();
          },
          item.id,
        );
        item.rev = lib.rev;
        this.finder?.acknowledge(item);
        this.onTransfer('success', item);
        return finish(meta ? 204 : 201);
      } catch (e) {
        item.error = uploadError(e);
        this.onTransfer('failure', item);
        throw e;
      } finally {
        this.active.delete(req);
        this.changed();
      }
    }
    if (!meta) throw failure(404);
    if (method === 'PROPFIND') {
      let xml = row(name, meta);
      if (meta.directory && req.headers.depth !== '0') {
        if (!local)
          for (const [k, v] of lib.items)
            if (k !== name && parent(k) === name && !isFinderInfo(k)) xml += row(k, v);
        for (const [k, v] of await metadata.list(lib, name)) xml += row(k, v);
      }
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      return finish(
        207,
        '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">' +
          xml +
          '</d:multistatus>',
      );
    }
    if (method === 'DELETE') {
      if (local) await metadata.remove(meta);
      else lib.remove(name);
      return finish(204);
    }
    if (method === 'MOVE' || method === 'COPY') {
      if (!req.headers.destination) throw failure(400);
      const target = resource(req.headers.destination);
      const copy = method === 'COPY',
        overwrite = req.headers.overwrite !== 'F';
      if (local !== isFinderInfo(target)) throw failure(403);
      const exists = local
        ? await metadata.relocate(lib, name, meta, target, copy, overwrite)
        : lib.items.has(target);
      if (!local) lib.relocate(name, target, copy, overwrite);
      return finish(exists ? 204 : 201);
    }
    if (method !== 'GET' && method !== 'HEAD') throw failure(405);
    if (meta.directory) return finish(200);
    const [first, last] = range(meta.size, req.headers.range);
    res.setHeader('Content-Length', String(last - first + 1));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Last-Modified', new Date(meta.time).toUTCString());
    if (req.headers.range) {
      res.statusCode = 206;
      res.setHeader('Content-Range', 'bytes ' + first + '-' + last + '/' + meta.size);
    }
    if (method === 'HEAD' || !meta.size) return res.end();
    if (local) return pipeline(createReadStream(meta.file, { start: first, end: last }), res);
    if (meta.sealed && !lib.key) {
      res.removeHeader('Content-Length');
      throw failure(423);
    }
    const item = {
      name,
      total: last - first + 1,
      done: 0,
      type: 'download',
      id: id(),
      startedAt: Date.now(),
    };
    this.active.set(req, item);
    this.changed();
    try {
      const data = Readable.from(lib.read(meta, first, last));
      data.on('data', (bytes) => {
        item.done += bytes.length;
        this.changed();
      });
      await pipeline(data, res);
    } finally {
      this.active.delete(req);
      this.changed();
    }
  }
}
async function mounted(folder) {
  const { stdout } = await exec('/sbin/mount', [], { timeout: 5000 });
  return stdout.split('\n').some((line) => line.includes(' on ' + folder + ' ('));
}
class Finder {
  constructor(binary, folder, bridge, changed) {
    this.binary = binary;
    this.folder = folder;
    this.bridge = bridge;
    this.changed = changed;
    this.queue = [];
    this.queueError = '';
    this.checkedAt = 0;
    this.completed = new Map();
    this.sequence = 0;
    bridge.finder = this;
  }
  // A virtual file can still exist in rclone until it verifies the PUT.
  // Keep it for the strict unmount check but do not show it as waiting.
  acknowledge(item) {
    const entry = this.queue.find(
      (x) => x.name === item.name && (!item.queueId || x.id === item.queueId),
    );
    if (entry) entry.acknowledged = true;
    this.completed.set(item.name, {
      id: item.queueId || entry?.id,
      sequence: this.sequence,
      attempt: item.attempt,
      total: item.total,
    });
  }
  async controlRequest(method, body = {}) {
    const result = await fetch(this.control + '/vfs/' + method, {
      method: 'POST',
      headers: { Authorization: this.authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
      redirect: 'error',
    });
    if (!result.ok) throw Error();
    return result.json();
  }
  // Periodic polls can share one in-flight request. Strict callers always
  // request a fresh snapshot after all earlier requests have settled.
  async poll(strict = false) {
    if (!this.child) return;
    const previous = this.polling;
    if (previous && !strict) return previous.catch(() => {});
    const child = this.child;
    const run = () => this.checkQueue(child, strict);
    const task = previous ? previous.then(run, run) : run();
    this.polling = task;
    try {
      await task;
    } finally {
      if (this.polling === task) this.polling = null;
    }
  }
  async checkQueue(child, strict) {
    const sequence = ++this.sequence;
    try {
      if (this.child !== child) throw Error();
      const { queue } = await this.controlRequest('queue');
      if (queue !== null && !Array.isArray(queue)) throw Error();
      const entries = (queue || []).map((x) => {
        if (!Number.isSafeInteger(x.id) || x.id < 0 || typeof x.name !== 'string' || !x.name)
          throw Error();
        const name = clean(x.name);
        const key = 'queue:' + x.id;
        const completed = this.completed.get(name);
        const tries = Number.isSafeInteger(x.tries) ? x.tries : 0;
        const uploading = !!x.uploading;
        const acknowledged =
          !!completed &&
          (!completed.id || completed.id === key) &&
          (!completed.total || completed.total === x.size) &&
          (sequence <= completed.sequence || (uploading && tries <= completed.attempt));
        return {
          id: key,
          name,
          total: x.size,
          done: 0,
          type: 'waiting',
          uploading,
          tries,
          acknowledged,
          retryAt:
            tries && !uploading && x.expiry > 0 ? Date.now() + Math.round(x.expiry * 1000) : 0,
        };
      });
      if (!entries.length && (strict || this.queue.some((x) => x.dirty))) {
        const base = path.join(this.cache, 'vfsMeta');
        const files = await fs
          .readdir(base, { recursive: true, withFileTypes: true })
          .catch((e) => {
            if (e.code === 'ENOENT') return [];
            throw e;
          });
        for (const entry of files) {
          if (!entry.isFile()) continue;
          const file = path.join(entry.parentPath, entry.name);
          const raw = await fs.readFile(file, 'utf8').catch((e) => {
            if (e.code === 'ENOENT') return '{}';
            throw e;
          });
          const info = JSON.parse(raw);
          if (!info.Dirty) continue;
          const relative = path.relative(base, file).split(path.sep);
          if (relative.length > 1) relative.shift();
          const name = clean(relative.join('/'));
          entries.push({
            id: 'dirty:' + createHash('sha256').update(name).digest('hex'),
            name,
            done: 0,
            total: info.Size || 0,
            type: 'waiting',
            dirty: true,
            tries: 0,
            uploading: false,
            acknowledged: false,
            retryAt: 0,
          });
        }
      }
      if (this.child !== child) throw Error();
      const acknowledged = new Set(entries.filter((x) => x.acknowledged).map((x) => x.name));
      for (const name of this.completed.keys())
        if (!acknowledged.has(name)) this.completed.delete(name);
      this.queue = entries;
      this.checkedAt = Date.now();
      this.queueError = '';
      this.changed();
    } catch {
      const message = 'Не удалось проверить очередь rclone.';
      if (this.child === child) {
        this.queueError = message;
        this.changed();
      }
      if (strict) throw Error(message);
    }
  }
  async retry() {
    if (!this.child || !this.ready) throw Error('Диск отключён.');
    const child = this.child;
    await this.poll(true);
    let count = 0;
    const failed = new Set();
    for (const x of this.queue) {
      if (!x.tries || x.uploading || x.acknowledged || !x.id.startsWith('queue:')) continue;
      if (this.child !== child) throw Error('Диск отключён.');
      try {
        // Ask rclone to schedule its own queued write now. Never send a
        // second upload or touch cache files to implement a manual retry.
        await this.controlRequest('queue-set-expiry', {
          id: Number(x.id.slice(6)),
          expiry: -1000000000,
        });
        count++;
      } catch {
        failed.add(x.id);
      }
    }
    if (this.child !== child) throw Error('Диск отключён.');
    await this.poll(true);
    if (this.queue.some((x) => failed.has(x.id) && !x.uploading && !x.acknowledged))
      throw Error('Не удалось ускорить повтор. Lipa повторит отправку автоматически.');
    return count;
  }
  async attach(cache) {
    if (this.child) return;
    await fs.mkdir(this.folder, { recursive: true });
    const root = await fs.realpath(this.folder);
    if (root !== this.folder || (await mounted(root)))
      throw Error('Папка уже подключена или является ссылкой.');
    if ((await fs.readdir(root)).some((x) => x !== '.DS_Store'))
      throw Error('Для диска нужна пустая папка Lipa Drive.');
    await fs.mkdir(cache, { recursive: true, mode: 0o700 });
    // A named config keeps rclone's VFS cache identity stable across port and
    // bearer-token rotation. The config has a fresh loopback token only.
    const temporary = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'lipa-mount-'));
    const config = path.join(temporary, 'local.conf');
    await fs.writeFile(
      config,
      [
        '[lipa]',
        'type = webdav',
        'vendor = other',
        'url = ' + this.bridge.url,
        'bearer_token = ' + this.bridge.token,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    this.cache = cache;
    const password = id();
    this.authorization = 'Basic ' + Buffer.from('local:' + password).toString('base64');
    const child = spawn(
      this.binary,
      [
        'nfsmount',
        'lipa:',
        root,
        '--config',
        config,
        '--rc',
        '--rc-addr=127.0.0.1:0',
        '--rc-user=local',
        '--cache-dir',
        cache,
        '--vfs-cache-mode=writes',
        '--vfs-write-back=2s',
        '--vfs-cache-max-age=2m',
        '--vfs-cache-poll-interval=30s',
        '--transfers=2',
        '--dir-cache-time=15s',
        '--vfs-read-chunk-size=1M',
        '--vfs-read-chunk-size-limit=24M',
        '--buffer-size=1M',
        '--volname=Lipa Drive',
        '-o',
        'actimeo=1,nonegnamecache',
        '--log-level=NOTICE',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          RCLONE_RC_PASS: password,
        },
      },
    );
    this.completed.clear();
    this.child = child;
    let last = '';
    child.stderr.on('data', (b) => {
      last = (last + b.toString()).slice(-2048);
      const m = /Serving remote control on (http:\/\/127\.0\.0\.1:\d+)\//.exec(last);
      if (m) this.control = m[1];
    });
    const ended = () => {
      fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
      if (this.child === child) {
        clearInterval(this.clock);
        this.child = null;
        this.control = null;
        this.ready = false;
        this.changed();
      }
    };
    child.on('error', ended);
    child.on('exit', ended);
    for (let i = 0; i < 70 && this.child; i++) {
      await wait(250);
      if (this.control && (await mounted(root))) {
        await this.poll(true);
        this.ready = true;
        this.clock = setInterval(() => this.poll(), 750);
        this.changed();
        return;
      }
    }
    await this.detach();
    throw Error(
      'Не удалось подключить диск в Finder. Проверьте доступ к локальной сети для Lipa Drive.',
    );
  }
  async detach() {
    clearInterval(this.clock);
    const process = this.child;
    if (!process) return;
    if (await mounted(this.folder)) {
      await exec('/sbin/umount', [this.folder], { timeout: 10000 }).catch(() => {});
      if (await mounted(this.folder)) {
        this.clock = setInterval(() => this.poll(), 750);
        throw Error('Закройте открытые на диске файлы.');
      }
    }
    if (process.exitCode == null) process.kill('SIGTERM');
    for (let i = 0; i < 20 && this.child; i++) await wait(100);
    if (this.child) throw Error('Дождитесь отключения диска.');
  }
}
module.exports = { Bridge, Finder, range, mounted, isFinderInfo };
