'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const { Bridge, Finder, mounted, isFinderInfo } = require('../service/bridge');
const { Library } = require('../service/library');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'lipa-bridge-'));
  const folder = path.join(dir, 'Test Drive');
  const events = [];
  const lib = new Library({}, path.join(dir, 'catalog.json'), () => {});
  const bridge = new Bridge(
    lib,
    () => {},
    (event, item) => events.push({ event, ...item }),
  );
  const finder = new Finder(path.resolve('vendor/rclone'), folder, bridge, () => {});
  await bridge.start();
  t.after(async () => {
    try {
      if (finder.child?.kill) await finder.detach();
    } finally {
      clearTimeout(lib.timer);
      await bridge.close();
      if (!process.env.LIPA_TEST_MOUNT || !(await mounted(folder)))
        await fs.rm(dir, { recursive: true, force: true });
    }
  });
  const request = (name, method, headers = {}, body) =>
    fetch(bridge.url + name, {
      method,
      body,
      headers: { authorization: 'Bearer ' + bridge.token, ...headers },
    });
  return { dir, folder, events, lib, bridge, finder, request };
}

test('AppleDouble data is readable, movable and verifiable without an upload', async (t) => {
  const { request, lib, bridge, events } = await fixture(t);
  const name = '._MetadataFile';
  const data = randomBytes(8192);
  assert.equal((await request(name, 'PUT', {}, data)).status, 201);
  const props = await request(name, 'PROPFIND', { Depth: '0' });
  assert.equal(props.status, 207);
  assert.match(await props.text(), /<d:getcontentlength>8192</);
  assert.match(await (await request('', 'PROPFIND', { Depth: '1' })).text(), /\._MetadataFile/);
  assert.equal((await request(name, 'HEAD')).headers.get('content-length'), '8192');
  const part = await request(name, 'GET', { Range: 'bytes=31-51' });
  assert.equal(part.status, 206);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), data.subarray(31, 52));
  const copy = '._Copy';
  const moved = '._Renamed';
  assert.equal((await request(name, 'COPY', { Destination: bridge.url + copy })).status, 201);
  assert.equal(
    (await request(name, 'MOVE', { Destination: bridge.url + copy, Overwrite: 'F' })).status,
    412,
  );
  assert.equal((await request(copy, 'MOVE', { Destination: bridge.url + moved })).status, 201);
  assert.equal((await request(copy, 'GET')).status, 404);
  assert.deepEqual(Buffer.from(await (await request(moved, 'GET')).arrayBuffer()), data);
  assert.equal((await request(moved, 'MOVE', { Destination: bridge.url + 'public' })).status, 403);
  assert.equal((await request(name, 'DELETE')).status, 204);
  assert.equal((await request(name, 'PROPFIND')).status, 404);
  assert.equal(lib.items.size, 1);
  assert.equal(lib.dirty, false);
  assert.deepEqual(events, []);
});

test('Existing Finder records, local system directories and ordinary cloud files stay separate', async (t) => {
  const { request, lib, bridge } = await fixture(t);
  const base = lib.file + '.finder';
  await fs.mkdir(base);
  await fs.writeFile(path.join(base, createHash('sha256').update('/').digest('hex')), 'previous');
  assert.equal(await (await request('.DS_Store', 'GET')).text(), 'previous');
  assert.equal((await request('.TemporaryItems/missing', 'PUT', {}, 'data')).status, 409);
  assert.equal((await request('.TemporaryItems', 'MKCOL')).status, 201);
  assert.equal((await request('.TemporaryItems/sub', 'MKCOL')).status, 201);
  assert.equal((await request('.TemporaryItems/sub/a', 'PUT', {}, 'A')).status, 201);
  assert.equal(
    (
      await request('.TemporaryItems/sub', 'MOVE', {
        Destination: bridge.url + '.TemporaryItems/sub2',
      })
    ).status,
    201,
  );
  assert.equal(await (await request('.TemporaryItems/sub2/a', 'GET')).text(), 'A');
  assert.match(await (await request('.TemporaryItems/sub2', 'PROPFIND')).text(), /sub2\/a/);
  assert.equal((await request('.TemporaryItems', 'DELETE')).status, 204);
  assert.equal((await request('.TemporaryItems', 'PROPFIND')).status, 404);
  assert.equal(isFinderInfo('/folder/.Trashes/fragment'), true);
  assert.equal(isFinderInfo('/folder/._cover'), true);
  assert.equal(isFinderInfo('/folder/.Spotlight-V100.backup'), false);
  assert.equal(lib.items.size, 1);
  await fs.symlink(lib.file, path.join(base, 'files', '._link'));
  assert.equal((await request('._link', 'GET')).status, 403);
});

test('PUT emits identified attempts and sanitizes failure details', async (t) => {
  const { request, lib, events, bridge } = await fixture(t);
  let operationId;
  lib.write = async (name, input, length, progress, id) => {
    operationId = id;
    for await (const data of input) progress(data.length);
    if (name === '/fail') throw Error('private diagnostics');
    lib.rev = 'confirmed';
  };
  assert.equal((await request('a', 'PUT', {}, 'abc')).status, 201);
  assert.equal(events[0].id, operationId);
  assert.equal(events[1].rev, 'confirmed');
  assert.equal(events[1].done, 3);
  assert.equal((await request('fail', 'PUT', {}, 'abc')).status, 503);
  assert.deepEqual(
    events.map((x) => x.event),
    ['start', 'success', 'start', 'failure'],
  );
  assert.notEqual(events[0].id, events[2].id);
  assert.equal(events[2].id, operationId);
  assert.equal(events[3].id, operationId);
  assert.ok(events[3].error);
  assert.doesNotMatch(JSON.stringify(events), /private diagnostics/);
  assert.equal(bridge.active.size, 0);
});

test('Failed queue checks keep previous data and block strict checks until recovery', async (t) => {
  const { finder, dir } = await fixture(t);
  finder.child = {};
  finder.cache = dir;
  finder.controlRequest = async () => ({ queue: [{ name: 'a', id: 1, size: 5 }] });
  await finder.poll();
  const stamp = finder.checkedAt;
  assert.ok(stamp);
  finder.controlRequest = async () => {
    throw Error('private diagnostics');
  };
  await finder.poll();
  assert.equal(finder.checkedAt, stamp);
  assert.equal(finder.queue[0].name, '/a');
  assert.match(finder.queueError, /проверить очередь/);
  await assert.rejects(finder.poll(true), /проверить очередь/);
  finder.controlRequest = async () => ({});
  await assert.rejects(finder.poll(true), /проверить очередь/);
  const root = path.join(dir, 'vfsMeta', 'lipa', 'folder');
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'file'), JSON.stringify({ Dirty: true, Size: 50 }));
  finder.controlRequest = async () => ({ queue: [] });
  await finder.poll(true);
  assert.equal(finder.queueError, '');
  assert.equal(finder.queue[0].name, '/folder/file');
  assert.equal(finder.queue[0].dirty, true);
  await finder.poll();
  assert.equal(finder.queue[0].dirty, true);
  await fs.writeFile(path.join(root, 'file'), JSON.stringify({ Dirty: false, Size: 50 }));
  await finder.poll(true);
  assert.equal(finder.queue.length, 0);
});

test('A late queue snapshot cannot turn a confirmed PUT back into a pending upload', async (t) => {
  const { finder, dir } = await fixture(t);
  finder.child = {};
  finder.cache = dir;
  const file = { name: 'item', id: 1, size: 12, tries: 0 };
  finder.controlRequest = async () => ({ queue: [file] });
  await finder.poll();
  const queued = finder.queue[0];
  let resolve;
  finder.controlRequest = () =>
    new Promise((r) => {
      resolve = r;
    });
  const early = finder.poll();
  finder.acknowledge({ name: '/item', total: 12, attempt: 1, queueId: queued.id });
  assert.equal(finder.queue[0].acknowledged, true);
  resolve({ queue: [file] });
  await early;
  assert.equal(finder.queue[0].acknowledged, true);
  finder.controlRequest = async () => ({ queue: [{ ...file, uploading: true, tries: 1 }] });
  await finder.poll(true);
  assert.equal(finder.queue[0].acknowledged, true);
  finder.controlRequest = async () => ({ queue: [{ ...file, id: 2 }] });
  await finder.poll();
  assert.equal(finder.queue[0].acknowledged, false);
  assert.notEqual(finder.queue[0].id, queued.id);
});

test('Manual retry only advances failed waiting entries through the rclone scheduler', async (t) => {
  const { finder, dir } = await fixture(t);
  finder.child = {};
  finder.cache = dir;
  finder.ready = true;
  const calls = [];
  finder.controlRequest = async (method, body) => {
    if (method === 'queue')
      return {
        queue: [
          { id: 10, name: 'new', tries: 0, size: 4 },
          { id: 11, name: 'failed', tries: 1, size: 5, expiry: 20 },
          { id: 12, name: 'active', tries: 2, size: 5, uploading: true },
        ],
      };
    calls.push({ method, body });
    return {};
  };
  assert.equal(await finder.retry(), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'queue-set-expiry');
  assert.equal(calls[0].body.id, 11);
  assert.ok(calls[0].body.expiry < 0);
});

test(
  'AppleDouble write leaves the real rclone queue and survives an empty-cache remount',
  { skip: !process.env.LIPA_TEST_MOUNT, timeout: 90000 },
  async (t) => {
    const { finder, dir, folder, lib, events } = await fixture(t);
    const bytes = randomBytes(8192);
    const file = path.join(folder, '._MetadataFile');
    await finder.attach(path.join(dir, 'cache'));
    await fs.writeFile(file, bytes);
    let seen = false;
    for (let i = 0; i < 45; i++) {
      await pause(250);
      await finder.poll(true);
      if (finder.queue.some((x) => x.name === '/._MetadataFile')) seen = true;
      if (seen && !finder.queue.length) break;
    }
    assert.equal(finder.queueError, '');
    assert.equal(finder.queue.length, 0);
    assert.equal(lib.items.size, 1);
    assert.deepEqual(events, []);
    await finder.detach();
    await finder.attach(path.join(dir, 'other-cache'));
    assert.deepEqual(await fs.readFile(file), bytes);
  },
);
