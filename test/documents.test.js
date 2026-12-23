'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Api } = require('telegram');
const { Library, CHUNK } = require('../service/library');
const { attachment, legacyLabels } = require('../service/names');
const { Cloud } = require('../service/cloud');
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lipa-documents-'));
  const file = path.join(dir, 'index.json');
  const stored = [],
    deleted = [],
    events = [];
  const remote = {
    async put(data, catalog, label) {
      if (catalog) {
        events.push('catalog');
        this.remote = JSON.parse(data);
      } else stored.push(label);
      return catalog ? 1000 : stored.length;
    },
    async latest() {
      return this.remote;
    },
    async deleteBlocks(batch) {
      events.push('delete');
      for (const { id } of batch) deleted.push(id);
    },
  };
  async function create() {
    const l = new Library(remote, file, () => {});
    await l.refresh(true);
    t.after(() => clearTimeout(l.timer));
    return l;
  }
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const lib = await create();
  return { lib, stored, deleted, events, remote, create };
}
async function put(lib, name, data = Buffer.from('plain document'), length = data.length) {
  await lib.write(name, [data], length, () => {});
}
test('Names are preserved for documents and multipart uploads without exposing folders', async (t) => {
  const { lib, stored } = await setup(t);
  lib.mkdir('/Личное');
  await put(lib, '/Личное/Документ [1].pdf');
  assert.deepEqual(stored[0], { name: 'Документ [1].pdf', caption: '📄 Документ [1].pdf' });
  await put(lib, '/video.mov', Buffer.alloc(CHUNK + 5));
  assert.equal(stored[1].name, 'video.mov.part001');
  assert.equal(stored[2].name, 'video.mov.part002');
  assert.equal(stored[2].caption, '📄 video.mov · часть 2 из 2');
  await put(lib, '/one.bin', Buffer.alloc(CHUNK), null);
  assert.equal(stored[3].name, 'one.bin');
  const long = attachment('/' + 'Ж'.repeat(200) + '.pdf', 0, 3);
  assert.ok(Buffer.byteLength(long.name) <= 255 && long.name.endsWith('.pdf.part001'));
  await lib.setEncryption(true, 'example pass');
  await put(lib, '/private.pdf');
  assert.equal(stored[4], undefined);
  assert.deepEqual(legacyLabels(lib.items), []);
});
test('Copies protect shared messages. A final folder removal commits first, then deletes only its data', async (t) => {
  const { lib, deleted, events, remote } = await setup(t);
  lib.mkdir('/folder');
  await put(lib, '/folder/test.txt');
  lib.relocate('/folder/test.txt', '/copy', true, false);
  lib.remove('/folder/test.txt');
  await lib.flush();
  assert.deepEqual(deleted, []);
  lib.relocate('/copy', '/folder/renamed', false, false);
  await put(lib, '/another');
  await put(lib, '/folder/second');
  lib.remove('/folder');
  await lib.flush();
  assert.deepEqual(events, ['catalog', 'catalog', 'delete']);
  assert.deepEqual(deleted, [1, 3]);
  assert.equal(lib.items.get('/another').blocks[0].id, 2);
  assert.equal(lib.pending.size, 0);
  assert.equal(remote.remote.pending, undefined);
});
test('No deletion before a confirmed snapshot, retry from a durable local journal after failure', async (t) => {
  const { lib, remote, deleted, create } = await setup(t);
  await put(lib, '/file');
  await lib.flush();
  lib.remove('/file');
  const original = remote.put;
  remote.put = async () => {
    throw Error('network unavailable');
  };
  await assert.rejects(lib.flush());
  assert.deepEqual(deleted, []);
  remote.put = original;
  const erase = remote.deleteBlocks;
  remote.deleteBlocks = async () => {
    throw Error('temporary error');
  };
  await assert.rejects(lib.flush());
  assert.equal(lib.dirty, false);
  assert.equal(lib.pending.size, 1);
  assert.equal(remote.remote.pending, undefined);
  clearTimeout(lib.timer);
  remote.deleteBlocks = erase;
  const again = await create();
  await again.flush();
  assert.deepEqual(deleted, [1]);
  assert.equal(again.pending.size, 0);
  const restart = await create();
  await restart.flush();
  assert.deepEqual(deleted, [1]);
});
test('Revision conflicts and remote deletion instructions cannot remove live documents', async (t) => {
  const { lib, remote, deleted, create } = await setup(t);
  await put(lib, '/file');
  await lib.flush();
  remote.remote.pending = [{ id: 23, size: 1 }];
  const clean = await create();
  assert.equal(clean.pending.size, 0);
  lib.remove('/file');
  remote.remote.rev = 'changed-elsewhere';
  await assert.rejects(lib.flush(), /конфликт/);
  assert.deepEqual(deleted, []);
});
function client(t) {
  const cloud = new Cloud({ id: 12345, hash: 'a'.repeat(32) }, () => {});
  t.after(() => cloud.stop());
  cloud.peer = new Api.Channel({ id: 17, title: 'Lipa Drive', creator: true, broadcast: true });
  cloud.id = '17';
  return cloud;
}
const post = (id, name, caption = '') => ({
  id,
  message: caption,
  peerId: { channelId: 17 },
  media: {
    document: {
      id: 100 + id,
      size: 40,
      attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
    },
  },
});
test('Legacy captions preserve IDs, ignore shared and encrypted data and do not overwrite manual edits', async (t) => {
  const cloud = client(t);
  const rows = new Map([
    ['/old.pdf', { blocks: [{ id: 1, n: 40 }] }],
    ['/shared', { blocks: [{ id: 2, n: 40 }] }],
    ['/another', { blocks: [{ id: 2, n: 40 }] }],
    ['/locked', { sealed: true, blocks: [{ id: 3, n: 40 }] }],
    ['/manual', { blocks: [{ id: 4, n: 40 }] }],
  ]);
  const docs = [post(1, 'block.bin'), post(4, 'block.bin', 'my own note')];
  const labels = legacyLabels(rows);
  assert.deepEqual(
    labels.map((x) => x.id),
    [1, 4],
  );
  cloud.client.invoke = async (req) => {
    assert.ok(req instanceof Api.channels.GetFullChannel);
    return { fullChat: { about: 'lipa.drive/files/v1', participantsCount: 1 } };
  };
  cloud.client.getMessages = async (_, { ids }) => docs.filter((m) => ids.includes(m.id));
  cloud.client.editMessage = async (_, opts) => {
    assert.equal(opts.message, 1);
    assert.equal(opts.file, undefined);
    docs[0].message = opts.text;
  };
  assert.equal(await cloud.labelLegacy(labels), 1);
  assert.equal(docs[0].message, '📄 old.pdf');
  assert.equal(docs[1].message, 'my own note');
  assert.equal(await cloud.labelLegacy(labels), 0);
});
test('Cloud refuses catalog and foreign messages, confirms deletions with a channel-only request', async (t) => {
  const cloud = client(t);
  const docs = [
    post(1, 'block.bin'),
    post(2, 'test.txt', '📄 test.txt'),
    post(3, 'catalog.json', '#LipaDriveCatalogV1'),
    post(4, 'block.bin'),
  ];
  docs[3].peerId.channelId = 99;
  let removed = [];
  cloud.client.getMessages = async (_, { ids }) =>
    docs.filter((m) => ids.includes(m.id) && !removed.includes(m.id));
  cloud.client.invoke = async (req) => {
    assert.ok(req instanceof Api.channels.DeleteMessages);
    assert.equal(req.channel, cloud.peer);
    removed.push(...req.id);
  };
  for (const id of [3, 4]) await assert.rejects(cloud.deleteBlocks([{ id, size: 40 }]));
  assert.deepEqual(removed, []);
  const batch = [
    { id: 1, size: 40 },
    { id: 2, size: 40, named: true },
  ];
  await cloud.deleteBlocks(batch);
  assert.deepEqual(removed, [1, 2]);
  await cloud.deleteBlocks(batch);
  assert.deepEqual(removed, [1, 2]);
});
