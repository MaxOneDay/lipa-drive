'use strict';
const http = require('node:http');
const { createReadStream, createWriteStream } = require('node:fs');
const { createHash, randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { clean, parent, failure } = require('./library');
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
// Finder writes a .DS_Store per directory. rclone validates each PUT with
// a PROPFIND. Preserve these files locally, outside the cloud catalog.
const isFinderInfo = (name) => path.posix.basename(name) === '.DS_Store';
function infoPath(lib, name) {
  const digest = createHash('sha256').update(parent(name)).digest('hex');
  return path.join(lib.file + '.finder', digest);
}
async function finderInfo(file) {
  try {
    const stat = await fs.stat(file);
    return { size: stat.size, time: Math.floor(stat.mtimeMs) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}
async function writeInfo(file, req) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + id();
  try {
    await pipeline(req, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    await fs.rename(tmp, file);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}
class Bridge {
  constructor(library, changed) {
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
    const local = isFinderInfo(name) ? infoPath(lib, name) : null;
    const meta = local ? await finderInfo(local) : lib.items.get(name);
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
    if (/(^|\/)(\._[^/]*|\.Spotlight-V100|\.fseventsd|\.Trashes|\.TemporaryItems)(\/|$)/.test(name)) {
      req.resume();
      return finish(['PUT', 'MKCOL'].includes(method) ? 201 : 404);
    }
    if (local) {
      if (!lib.items.get(parent(name))?.directory) throw failure(409);
      if (method === 'PUT') {
        await writeInfo(local, req);
        return finish(meta ? 204 : 201);
      }
      if (method === 'MKCOL') throw failure(405);
    }
    if (method === 'MKCOL') {
      lib.mkdir(name);
      return finish(201);
    }
    if (method === 'PUT') {
      const total = Number(req.headers['content-length']) || 0;
      const item = { name, total, done: 0, type: 'upload' };
      this.active.set(req, item);
      this.changed();
      try {
        await lib.write(name, req, req.headers['content-length'], (n) => {
          item.done = n;
          this.changed();
        });
        return finish(meta ? 204 : 201);
      } finally {
        this.active.delete(req);
        this.changed();
      }
    }
    if (!meta) throw failure(404);
    if (method === 'PROPFIND') {
      let xml = row(name, meta);
      if (meta.directory && req.headers.depth !== '0') {
        for (const [k, v] of lib.items) if (k !== name && parent(k) === name) xml += row(k, v);
        const child = path.posix.join(name, '.DS_Store');
        const info = await finderInfo(infoPath(lib, child));
        if (info) xml += row(child, info);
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
      if (local) await fs.unlink(local);
      else lib.remove(name);
      return finish(204);
    }
    if (method === 'MOVE' || method === 'COPY') {
      if (!req.headers.destination) throw failure(400);
      const target = resource(req.headers.destination),
        exists = lib.items.has(target);
      if (local || isFinderInfo(target)) throw failure(403);
      lib.relocate(name, target, method === 'COPY', req.headers.overwrite !== 'F');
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
    if (local) return pipeline(createReadStream(local, { start: first, end: last }), res);
    if (meta.sealed && !lib.key) {
      res.removeHeader('Content-Length');
      throw failure(423);
    }
    const item = { name, total: last - first + 1, done: 0, type: 'download' };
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
  }
  async poll(strict = false) {
    if (!this.child) return;
    try {
      const r = await fetch(this.control + '/vfs/queue', {
        method: 'POST',
        headers: { Authorization: this.authorization, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(2500),
      });
      if (!r.ok) throw Error();
      const { queue } = await r.json();
      this.queue = (queue || []).map((x) => ({
        name: '/' + x.name,
        done: 0,
        total: x.size,
        type: 'waiting',
      }));
      if (strict && !this.queue.length) {
        const base = path.join(this.cache, 'vfsMeta');
        const entries = await fs.readdir(base, { recursive: true, withFileTypes: true }).catch((e) => {
          if (e.code === 'ENOENT') return [];
          throw e;
        });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const file = path.join(entry.parentPath, entry.name);
          const raw = await fs.readFile(file, 'utf8').catch((e) => {
            if (e.code === 'ENOENT') return '{}';
            throw e;
          });
          const info = JSON.parse(raw);
          if (info.Dirty)
            this.queue.push({ name: entry.name, done: 0, total: info.Size || 0, type: 'waiting' });
        }
      }
      this.changed();
    } catch {
      if (strict) throw Error('Не удалось проверить очередь rclone.');
    }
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
        '--vfs-read-chunk-size=8M',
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
        this.clock = setInterval(() => this.poll(), 2500);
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
        this.clock = setInterval(() => this.poll(), 2500);
        throw Error('Закройте открытые на диске файлы.');
      }
    }
    if (process.exitCode == null) process.kill('SIGTERM');
    for (let i = 0; i < 20 && this.child; i++) await wait(100);
    if (this.child) throw Error('Дождитесь отключения диска.');
  }
}
module.exports = { Bridge, Finder, range, mounted, isFinderInfo };
