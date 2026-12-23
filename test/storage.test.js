'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Bridge, Finder, mounted } = require('../service/bridge');
const { Library, CHUNK } = require('../service/library');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'lipa-check-'));
  const storage = new Map();
  const cloud = {
    async get(id) {
      return storage.get(id);
    },
    async put(data, catalog) {
      if (catalog) this.head = JSON.parse(data.toString());
      const id = (this.sequence || 0) + 1;
      this.sequence = id;
      storage.set(id, data);
      return id;
    },
    async deleteBlocks(entries) {
      for (const { id } of entries) storage.delete(id);
    },
    async latest() {
      return this.head;
    },
  };
  const lib = new Library(cloud, path.join(dir, 'catalog.json'), () => {});
  await lib.refresh(true);
  const bridge = new Bridge(lib, () => {});
  await bridge.start();
  t.after(async () => {
    clearTimeout(lib.timer);
    await bridge.close();
    if (!process.env.LIPA_TEST_MOUNT || !(await mounted(path.join(dir, 'Test Drive'))))
      await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, lib, bridge, cloud, storage };
}
test('Split encrypted files, random reads, integrity, catalog restore and interruption', async (t) => {
  const { lib, cloud, storage, dir } = await fixture(t);
  const clear = crypto.randomBytes(CHUNK + 289);
  await lib.setEncryption(true, 'an-example-password');
  lib.mkdir('/Фото');
  const key = '/Фото/папка.bin';
  await lib.write(key, [clear], clear.length, () => {});
  assert.equal(lib.items.get(key).blocks.length, 2);
  assert.notDeepEqual(storage.get(1).subarray(0, 20), clear.subarray(0, 20));
  await lib.flush();
  const recovered = new Library(cloud, path.join(dir, 'other.json'), () => {});
  t.after(() => clearTimeout(recovered.timer));
  await recovered.refresh(true);
  await assert.rejects(recovered.setEncryption(true, 'incorrect'));
  await recovered.setEncryption(true, 'an-example-password');
  const chunks = [];
  for await (const chunk of recovered.read(recovered.items.get(key), CHUNK - 10, CHUNK + 41))
    chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), clear.subarray(CHUNK - 10, CHUNK + 42));
  await assert.rejects(lib.write(key, [Buffer.from('bad')], 44, () => {}));
  assert.equal(lib.items.get(key).size, clear.length);
  storage.get(1)[0] ^= 1;
  await assert.rejects(lib.read(lib.items.get(key), 0, 1).next());
});
test('Authenticated WebDAV and non-destructive move, copy and delete', async (t) => {
  const { lib, bridge, storage } = await fixture(t);
  const headers = { authorization: 'Bearer ' + bridge.token };
  assert.equal((await fetch(bridge.url)).status, 401);
  const req = (url, method, more = {}) => fetch(bridge.url + url, { method, headers, ...more });
  assert.equal((await req('a', 'PUT', { body: 'upload' })).status, 201);
  assert.equal(
    (await req('a', 'COPY', { headers: { ...headers, Destination: bridge.url + 'b' } })).status,
    201,
  );
  assert.equal(
    (await req('b', 'MOVE', { headers: { ...headers, Destination: bridge.url + 'c' } })).status,
    201,
  );
  assert.equal((await req('c', 'GET', { headers: { ...headers, Range: 'bytes=1-3' } })).status, 206);
  assert.equal(
    await (await req('c', 'GET', { headers: { ...headers, Range: 'bytes=1-3' } })).text(),
    'plo',
  );
  await req('a', 'DELETE');
  assert.equal(await (await req('c', 'GET')).text(), 'upload');
  assert.equal(storage.size, 1);
  assert.equal(lib.items.has('/a'), false);
});
test('Finder metadata survives WebDAV verification without entering Telegram', async (t) => {
  const { lib, bridge, storage } = await fixture(t);
  const bytes = crypto.randomBytes(8196);
  const req = (url, method, headers = {}, body) =>
    fetch(bridge.url + url, {
      method,
      headers: { authorization: 'Bearer ' + bridge.token, ...headers },
      body,
    });
  const name = '.DS_Store';
  assert.equal((await req(name, 'PUT', {}, bytes)).status, 201);
  const props = await req(name, 'PROPFIND', { Depth: '0' });
  assert.equal(props.status, 207);
  assert.match(await props.text(), /<d:getcontentlength>8196</);
  assert.match(await (await req('', 'PROPFIND', { Depth: '1' })).text(), /\.DS_Store/);
  assert.equal((await req(name, 'HEAD')).headers.get('content-length'), '8196');
  assert.ok(
    Buffer.from(await (await req(name, 'GET', { Range: 'bytes=3-9' })).arrayBuffer()).equals(
      bytes.subarray(3, 10),
    ),
  );
  assert.equal((await req(name, 'MOVE', { Destination: bridge.url + 'export.bin' })).status, 403);
  assert.equal((await req(name, 'PUT', {}, bytes.subarray(0, 123))).status, 204);
  assert.equal((await req(name, 'DELETE')).status, 204);
  assert.equal((await req(name, 'PROPFIND')).status, 404);
  assert.equal(lib.items.size, 1);
  assert.equal(lib.dirty, false);
  assert.equal(storage.size, 0);
  assert.equal((await req('.DS_Store.backup', 'PUT', {}, bytes)).status, 201);
  assert.ok(lib.items.has('/.DS_Store.backup'));
});
test(
  'Finder integration with rclone and in-memory Telegram substitute',
  { skip: !process.env.LIPA_TEST_MOUNT, timeout: 140000 },
  async (t) => {
    const { lib, dir, bridge, storage } = await fixture(t);
    const folder = path.join(dir, 'Test Drive');
    const finder = new Finder(path.resolve('vendor/rclone'), folder, bridge, () => {});
    try {
      await finder.attach(path.join(dir, 'cache'));
      await finder.poll(true);
      assert.equal(finder.ready, true);
      const finderData = crypto.randomBytes(8196);
      const sidecar = path.join(folder, '.DS_Store');
      await fs.writeFile(sidecar, finderData);
      const file = path.join(folder, 'hello.bin');
      const data = crypto.randomBytes(1024 * 1024 + 53);
      await fs.writeFile(file, data);
      for (let i = 0; i < 140 && lib.items.get('/hello.bin')?.size !== data.length; i++)
        await pause(500);
      const written = lib.items.get('/hello.bin');
      assert.equal(written?.size, data.length, 'write-back did not commit the complete file');
      assert.ok(data.equals(storage.get(written.blocks[0].id)), 'uploaded bytes differ');
      for (let i = 0; i < 60; i++) {
        await finder.poll(true);
        if (!finder.queue.length && !bridge.active.size) break;
        await pause(500);
      }
      assert.equal(finder.queue.length, 0, 'Finder metadata still pending');
      assert.ok(!lib.items.has('/.DS_Store'));
      await finder.detach();
      await finder.attach(path.join(dir, 'cache2'));
      assert.ok(finderData.equals(await fs.readFile(sidecar)), 'missing local Finder data');
      assert.ok(data.equals(await fs.readFile(file)), 'downloaded bytes differ');
      await fs.rename(file, path.join(folder, 'moved.bin'));
      assert.ok(lib.items.has('/moved.bin'));
      await fs.unlink(path.join(folder, 'moved.bin'));
      assert.ok(!lib.items.has('/moved.bin'));
    } finally {
      await finder.detach();
    }
  },
);
test(
  'WebDAV streaming beyond 2 GiB and full SHA-256 after restoring a fresh catalog',
  { skip: !process.env.LIPA_TEST_LARGE, timeout: 180000 },
  async (t) => {
    const { lib, dir, bridge, cloud, storage } = await fixture(t);
    const { deflateRawSync, inflateRawSync } = require('node:zlib');
    const { Readable } = require('node:stream');
    // Keep the mock backend bounded. Each generated MiB has a distinct prefix.
    const save = cloud.put.bind(cloud);
    cloud.put = async (data, catalog) =>
      save(catalog ? data : deflateRawSync(data, { level: 1 }), catalog);
    cloud.get = async (id) => inflateRawSync(storage.get(id));
    const length = 2 ** 31 + 1103;
    const digest = crypto.createHash('sha256');
    function* generate() {
      for (let offset = 0; offset < length; offset += 1024 * 1024) {
        const part = Buffer.alloc(Math.min(length - offset, 1024 * 1024), (offset >>> 20) % 251);
        part.writeUInt32LE(offset);
        digest.update(part);
        yield part;
      }
    }
    const headers = { authorization: 'Bearer ' + bridge.token };
    const url = bridge.url + 'large.bin';
    const response = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'content-length': String(length) },
      body: Readable.from(generate()),
      duplex: 'half',
    });
    assert.equal(response.status, 201);
    await lib.flush();
    const restored = new Library(cloud, path.join(dir, 'restored.json'), () => {});
    await restored.refresh(true);
    bridge.library = restored;
    const file = await fetch(url, { headers });
    assert.equal(file.status, 200);
    assert.equal(Number(file.headers.get('content-length')), length);
    const actual = crypto.createHash('sha256');
    for await (const packet of file.body) actual.update(packet);
    assert.equal(actual.digest('hex'), digest.digest('hex'));
  },
);
