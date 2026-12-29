'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Api, helpers } = require('telegram');
const { Cloud } = require('../service/cloud');
const { Library, CHUNK, PAGE } = require('../service/library');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lipa-events-'));
  const data = new Map(),
    events = [];
  let sequence = 0;
  const cloud = {
    async put(bytes, catalog) {
      if (catalog) this.latestSnapshot = JSON.parse(bytes);
      else data.set(++sequence, bytes);
      return sequence;
    },
    async get(id) {
      return data.get(id);
    },
    async latest() {
      return this.latestSnapshot;
    },
    async deleteBlocks(blocks) {
      for (const { id } of blocks) data.delete(id);
    },
  };
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  async function open() {
    const lib = new Library(
      cloud,
      path.join(dir, 'catalog.json'),
      () => {},
      (type, info) => events.push({ type, ...info }),
    );
    t.after(() => {
      clearTimeout(lib.timer);
      lib.clearCache();
    });
    await lib.refresh(true);
    return lib;
  }
  return { data, events, cloud, open, lib: await open() };
}

function write(lib, name, data = Buffer.from('abc')) {
  return lib.write(name, [data], data.length, () => {});
}
async function read(lib, name, start, end) {
  const chunks = [];
  for await (const part of lib.read(lib.items.get(name), start, end)) chunks.push(part);
  return Buffer.concat(chunks);
}

test('GramJS reports intermediate progress but a failed send never completes the file', async (t) => {
  const { lib, events, cloud } = await fixture(t);
  const telegram = new Cloud({ id: 12345, hash: 'a'.repeat(32) }, () => {});
  t.after(() => telegram.stop());
  telegram.client.getSender = async () => ({ send: async () => true });
  cloud.put = telegram.put.bind(telegram);
  const data = Buffer.alloc(1500000);
  const samples = [];
  const upload = () => lib.write('/demo.pdf', [data], data.length, (n) => samples.push(n), 'op-1');
  telegram.client.sendFile = async () => ({
    id: 5,
    media: { document: { size: data.length - 1 } },
  });
  await assert.rejects(upload(), /не подтвердил размер/);
  assert.ok(samples.length > 1);
  assert.ok(samples.every((n, i) => n > 0 && n < data.length && (!i || n > samples[i - 1])));
  assert.equal(events.length, 0);
  assert.equal(lib.items.has('/demo.pdf'), false);
  samples.length = 0;
  telegram.client.sendFile = async () => ({ id: 6, media: { document: { size: data.length } } });
  await upload();
  assert.equal(samples.at(-1), data.length);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'write');
  assert.equal(events[0].operationId, 'op-1');
  assert.equal(events[0].original, 'demo.pdf');
  assert.deepEqual(events[0].ids, [6]);
});

test('Progress is monotone across blocks and ignores late and duplicate callbacks', async (t) => {
  const { lib, cloud, events } = await fixture(t);
  const samples = [],
    callbacks = [];
  const put = cloud.put.bind(cloud);
  cloud.put = async (bytes, catalog, label, onProgress) => {
    callbacks.push(onProgress);
    for (const ratio of [0, 0.5, 0.5, 0.1, NaN, 1]) onProgress(ratio);
    return put(bytes, catalog, label);
  };
  await lib.write('/large', [Buffer.alloc(CHUNK + 100)], CHUNK + 100, (n) => samples.push(n));
  callbacks.forEach((fn) => fn(0.75));
  assert.deepEqual(samples, [CHUNK / 2, CHUNK, CHUNK + 50, CHUNK + 100]);
  await write(lib, '/zero', Buffer.alloc(0));
  assert.equal(events.at(-1).blocks, 0);
  assert.deepEqual(events.at(-1).ids, []);
});

test('One commit covers exactly the revisions uploaded, including concurrent replacement', async (t) => {
  const { lib, events, cloud, data } = await fixture(t);
  await write(lib, '/first');
  const first = lib.rev;
  await write(lib, '/next');
  const second = lib.rev;
  const put = cloud.put.bind(cloud);
  let release;
  const started = new Promise((resolve) => {
    cloud.put = async (bytes, catalog) => {
      if (catalog)
        await new Promise((done) => {
          release = done;
          resolve();
        });
      return put(bytes, catalog);
    };
  });
  const saving = lib.flush();
  await started;
  await write(lib, '/first', Buffer.from('replacement'));
  const replacement = lib.rev;
  assert.equal(events.at(-1).overwritten, true);
  release();
  await saving;
  const commit = events.at(-1);
  assert.equal(commit.type, 'commit');
  assert.deepEqual(commit.revisions, [first, second]);
  assert.equal(commit.rev, second);
  assert.equal(commit.items.get('/first').blocks[0].id, 1);
  assert.deepEqual(lib.revisions, [replacement]);
  assert.equal(lib.dirty, true);
  assert.ok(data.has(1));
  cloud.put = put;
  await lib.flush();
  assert.deepEqual(events.at(-1).revisions, [replacement]);
  assert.equal(events.at(-1).items.get('/first').blocks[0].id, 3);
  assert.equal(cloud.latestSnapshot.revisions, undefined);
});

test('An interrupted acknowledgement recovers the exact published revisions on restart', async (t) => {
  const { lib, events, cloud, open } = await fixture(t);
  await write(lib, '/a');
  await write(lib, '/b');
  const revisions = lib.revisions.slice();
  const put = cloud.put.bind(cloud);
  cloud.put = async (...args) => {
    await put(...args);
    throw Error('reply lost');
  };
  await assert.rejects(lib.flush(), /reply lost/);
  clearTimeout(lib.timer);
  assert.equal(events.at(-1).type, 'write');
  const restored = await open();
  assert.equal(restored.dirty, false);
  assert.equal(events.at(-1).type, 'commit');
  assert.deepEqual(events.at(-1).revisions, revisions);
  assert.deepEqual(restored.revisions, []);
});

test('Shared paths, replacements and confirmed deletion produce distinct receipts', async (t) => {
  const { lib, events, cloud, data } = await fixture(t);
  await write(lib, '/a.txt');
  await write(lib, '/a.txt');
  lib.relocate('/a.txt', '/b', true, false);
  assert.equal(events.at(-1).type, 'copy');
  lib.relocate('/b', '/c', false, false);
  assert.equal(events.at(-1).original, 'a.txt');
  lib.remove('/a.txt');
  assert.equal(events.at(-1).sharedPath, '/c');
  assert.deepEqual(events.at(-1).ids, []);
  await lib.flush();
  lib.remove('/c');
  assert.deepEqual(events.at(-1).ids, [2]);
  assert.equal(events.at(-1).shared, false);
  const erase = cloud.deleteBlocks;
  cloud.deleteBlocks = async () => {
    throw Error('offline');
  };
  await assert.rejects(lib.flush(), /offline/);
  assert.equal(events.at(-1).type, 'commit');
  assert.ok(lib.pending.has(2));
  cloud.deleteBlocks = erase;
  await lib.flush();
  assert.equal(events.at(-1).type, 'deleted');
  assert.deepEqual(events.at(-1).ids, [2]);
  assert.deepEqual([...data.keys()], [1]);
});

test('New plain blocks fetch verified ranges once. Corruption, truncation and legacy fallback', async (t) => {
  const { lib, cloud, data, open } = await fixture(t);
  const payload = Buffer.alloc(CHUNK, 5);
  payload[PAGE] = 7;
  payload[CHUNK - 1] = 9;
  await write(lib, '/preview', payload);
  await lib.flush();
  const reader = await open();
  const calls = [];
  cloud.getRange = async (id, start, length, size) => {
    calls.push([start, length, size]);
    return data.get(id).subarray(start, start + length);
  };
  const head = () => read(reader, '/preview', 0, 4095);
  const [first, second] = await Promise.all([head(), head()]);
  assert.deepEqual(first, payload.subarray(0, 4096));
  assert.deepEqual(second, first);
  await head();
  assert.deepEqual(calls, [[0, PAGE, CHUNK]]);
  assert.deepEqual(await read(reader, '/preview', PAGE - 1, PAGE + 1), Buffer.from([5, 7, 5]));
  assert.deepEqual(await read(reader, '/preview', CHUNK - 1, CHUNK - 1), Buffer.from([9]));
  reader.clearCache();
  cloud.getRange = async () => Buffer.alloc(PAGE - 1, 5);
  await assert.rejects(head(), { status: 502 });
  cloud.getRange = async () => Buffer.alloc(PAGE, 6);
  await assert.rejects(head(), { status: 502 });
  assert.equal(reader.cache.size, 0);
  delete reader.items.get('/preview').blocks[0].pages;
  assert.deepEqual(await head(), first);
  assert.equal(reader.cachedBytes, CHUNK);
});

test('GramJS range requests use the correct document DC and aligned offsets, including the tail', async (t) => {
  const cloud = new Cloud({ id: 12345, hash: 'a'.repeat(32) }, () => {});
  t.after(() => cloud.stop());
  const size = PAGE + 513;
  const doc = new Api.Document({
    id: helpers.returnBigInt(8),
    dcId: 3,
    size: helpers.returnBigInt(size),
  });
  cloud.client.getMessages = async () => [
    { id: 17, media: new Api.MessageMediaDocument({ document: doc }) },
  ];
  const requests = [];
  cloud.client.getSender = async (dcId) => ({ dcId });
  cloud.client.invokeWithSender = async (request, sender) => {
    assert.ok(request instanceof Api.upload.GetFile);
    assert.equal(sender.dcId, 3);
    const offset = Number(request.offset);
    requests.push(offset);
    return { bytes: Buffer.alloc(Math.min(request.limit, size - offset), 9) };
  };
  const bytes = await cloud.getRange(17, 0, PAGE, size);
  assert.equal(bytes.length, PAGE);
  assert.deepEqual(requests, [0, PAGE / 4, PAGE / 2, (3 * PAGE) / 4]);
  assert.equal((await cloud.getRange(17, PAGE, 513, size)).length, 513);
  assert.equal(requests.at(-1), PAGE);
  cloud.client.invokeWithSender = async () => ({ bytes: Buffer.alloc(512) });
  await assert.rejects(cloud.getRange(17, PAGE, 513, size), /размер/);
  await assert.rejects(cloud.getRange(17, PAGE, 512, size - 1), /отсутствует/);
});

test('Recovery after a lost publication ACK covers only the matching prefix', async (t) => {
  for (const restart of [false, true]) {
    const { lib, events, cloud, open } = await fixture(t);
    await write(lib, '/a');
    const first = lib.rev;
    const put = cloud.put.bind(cloud);
    cloud.put = async (...args) => {
      if (!args[1]) return put(...args);
      await put(...args);
      await write(lib, '/b');
      throw Error('reply lost');
    };
    await assert.rejects(lib.flush(), /reply lost/);
    clearTimeout(lib.timer);
    const second = lib.rev;
    cloud.put = put;
    const active = restart ? await open() : lib;
    await active.flush();
    const receipts = events.filter((e) => e.type === 'commit');
    assert.deepEqual(
      receipts.map((e) => e.revisions),
      [[first], [second]],
    );
    assert.equal(receipts[0].items.has('/b'), false);
    assert.equal(receipts[1].items.has('/b'), true);
    assert.equal(active.dirty, false);
  }
});

test('A failed local commit rolls back the change without issuing a receipt', async (t) => {
  const { lib, events } = await fixture(t);
  await write(lib, '/data');
  const previous = lib.items.get('/data');
  const rev = lib.rev;
  const file = lib.file;
  lib.file = path.join(file, 'bad');
  await assert.rejects(write(lib, '/data', Buffer.from('new')));
  assert.throws(() => lib.remove('/data'));
  assert.throws(() => lib.relocate('/data', '/copy', true, false));
  assert.equal(lib.rev, rev);
  assert.deepEqual(lib.revisions, [rev]);
  assert.equal(lib.pending.size, 0);
  assert.equal(lib.items.get('/data'), previous);
  assert.equal(lib.items.has('/copy'), false);
  assert.equal(events.length, 1);
  lib.file = file;
  await lib.flush();
  assert.equal(events.at(-1).type, 'commit');
});

test('Encrypted content keeps whole-block verification and avoids leaking an attachment name', async (t) => {
  const { lib, events, cloud } = await fixture(t);
  await lib.setEncryption(true, 'local example password');
  await write(lib, '/hidden.pdf', Buffer.alloc(PAGE + 1, 7));
  assert.equal(events.at(-1).sealed, true);
  assert.equal(events.at(-1).original, undefined);
  assert.equal(lib.items.get('/hidden.pdf').blocks[0].pages, undefined);
  cloud.getRange = () =>
    assert.fail('encrypted data cannot be read without its complete authentication tag');
  assert.deepEqual(await read(lib, '/hidden.pdf', 0, 2), Buffer.alloc(3, 7));
  lib.remove('/hidden.pdf');
  await lib.flush();
  assert.equal(lib.cachedBytes, 0);
});
