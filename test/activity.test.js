'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { Activity } = require('../service/activity');
const { Library } = require('../service/library');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lipa-history-'));
  const key = randomBytes(32);
  const file = path.join(dir, 'events.json');
  const catalog = path.join(dir, 'library.json');
  let serial = 0;
  const cloud = {
    async put(data, snapshot) {
      if (snapshot) this.remote = JSON.parse(data);
      return ++serial;
    },
    async latest() {
      return this.remote;
    },
    async deleteBlocks(entries) {
      if (this.failDelete) throw Error('offline');
      this.removed = entries.map((e) => e.id);
    },
  };
  let log, lib;
  const stop = () => {
    clearTimeout(lib?.timer);
    log?.close();
  };
  async function restart() {
    stop();
    log = new Activity(file, key);
    lib = new Library(
      cloud,
      catalog,
      () => {},
      (event, data) => log.event(event, data),
    );
    await lib.refresh(true);
    log.restore(lib);
    return { log, lib };
  }
  t.after(() => {
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ...(await restart()), cloud, key, file, restart };
}
function upload(lib, name, content = 'demo', id) {
  const bytes = Buffer.from(content);
  return lib.write(name, [bytes], bytes.length, () => {}, id);
}
test('A receipt survives queue lag and only appears upon the matching snapshot', async (t) => {
  const { log, lib, cloud } = await setup(t);
  const name = '/test.pdf';
  const queue = [{ id: 'queue:2', name, total: 4, tries: 1, uploading: true }];
  const file = { id: 'e1', name, type: 'upload', startedAt: 1000, total: 4, done: 1, attempt: 1 };
  assert.equal(log.activity([], queue)[0].type, 'waiting');
  assert.equal(log.activity([file], queue, 0, 2000)[0].speed, 1);
  assert.equal(log.activity([file], queue, 0, 24000)[0].stalled, true);
  await upload(lib, name, 'test', file.id);
  const items = log.activity([], queue);
  assert.deepEqual(
    items.map((x) => [x.type, x.id, x.done]),
    [['saving', 'e1', 4]],
  );
  assert.equal(log.view(lib).history.length, 0);
  assert.equal(log.view(lib).recentFiles.length, 0);
  log.event('commit', { rev: 'old', items: new Map() });
  assert.equal(log.activity([], queue).length, 1);
  cloud.latest = async () => {
    throw Error('broken link');
  };
  await assert.rejects(lib.flush(), /broken link/);
  assert.equal(log.history.length, 0);
  cloud.latest = async () => cloud.remote;
  await lib.flush();
  queue[0].acknowledged = true;
  assert.equal(log.activity([], queue).length, 0);
  const receipt = log.view(lib).history[0];
  assert.equal(receipt.type, 'done');
  assert.equal(receipt.id, 'e1');
  assert.equal(receipt.canOpen, true);
  assert.equal(receipt.message, undefined);
  assert.equal(log.message(lib, receipt.id), 1);
  assert.throws(() => log.message(lib, 'https://example.org'), /недоступно/);
});
test('Activity is local and encrypted. Dirty snapshots recover without guessing a success', async (t) => {
  const ctx = await setup(t);
  await upload(ctx.lib, '/private-file.txt');
  const recovered = await ctx.restart();
  assert.equal(recovered.log.activity([], [])[0].type, 'saving');
  assert.equal(recovered.log.history.length, 0);
  await recovered.lib.flush();
  const { log, lib } = await ctx.restart();
  assert.equal(log.history.length, 1);
  assert.equal(log.view(lib).recentFiles[0].canOpen, true);
  assert.ok(!fs.readFileSync(ctx.file, 'utf8').includes('private-file.txt'));
  const unreadable = new Activity(ctx.file, randomBytes(32));
  assert.ok(unreadable.problem);
  assert.deepEqual(unreadable.history, []);
  log.clear();
  const next = await ctx.restart();
  assert.deepEqual(next.log.history, []);
  assert.equal(next.log.view(next.lib).recentFiles.length, 1);
});
test('Simultaneous changes publish only the files present in each snapshot', async (t) => {
  const { lib, log, cloud } = await setup(t);
  await upload(lib, '/x.pdf', 'first');
  await upload(lib, '/x.pdf', 'second');
  let resume;
  cloud.latest = () =>
    new Promise((resolve) => {
      resume = resolve;
    });
  const publishing = lib.flush();
  await upload(lib, '/next.pdf', 'third');
  resume(undefined);
  await publishing;
  assert.deepEqual(
    log.view(lib).history.map((r) => r.type),
    ['replaced'],
  );
  assert.equal(log.history[0].previous, true);
  assert.deepEqual(
    log.activity([], []).map((r) => r.name),
    ['/next.pdf'],
  );
  cloud.latest = async () => cloud.remote;
  await lib.flush();
  const initial = log.history.find((r) => r.name === '/x.pdf');
  lib.remove('/x.pdf');
  assert.throws(() => log.message(lib, initial.id), /недоступно/);
  await lib.flush();
  assert.equal(log.history[0].type, 'deleted');
  assert.equal(log.history[0].previous, true);
  assert.deepEqual(cloud.removed, [2]);
});
test('Shared and last copies have distinct outcomes, including a restart during deletion', async (t) => {
  const { lib, log, cloud, restart } = await setup(t);
  await upload(lib, '/source.pdf');
  lib.relocate('/source.pdf', '/copy.pdf', true, false);
  await lib.flush();
  lib.remove('/source.pdf');
  await lib.flush();
  assert.equal(log.history[0].type, 'shared');
  assert.equal(log.history[0].sharedPath, '/copy.pdf');
  assert.equal(cloud.removed, undefined);
  cloud.failDelete = true;
  lib.remove('/copy.pdf');
  await assert.rejects(lib.flush(), /offline/);
  const item = log.activity([], [])[0];
  assert.equal(item.type, 'deleting');
  assert.ok(item.committed);
  assert.equal(log.history[0].type, 'shared');
  const next = await restart();
  assert.equal(next.log.activity([], [])[0].type, 'deleting');
  cloud.failDelete = false;
  await next.lib.flush();
  assert.deepEqual(cloud.removed, [1]);
  assert.equal(next.log.history[0].type, 'deleted');
  assert.deepEqual(next.log.pending, []);
});
test('An empty document has no Telegram message. Old receipts cannot open a replacement', async (t) => {
  const { lib, log } = await setup(t);
  await upload(lib, '/file', '');
  await lib.flush();
  assert.equal(log.view(lib).history[0].type, 'empty');
  assert.equal(log.view(lib).history[0].canOpen, false);
  await upload(lib, '/file', 'abc');
  await lib.flush();
  const id = log.history[0].id;
  assert.ok(log.message(lib, id));
  await upload(lib, '/file', 'def');
  await lib.flush();
  assert.throws(() => log.message(lib, id), /недоступно/);
});
test('Retry reason survives a queue snapshot but clears on the next attempt', async (t) => {
  const { log } = await setup(t);
  const item = { name: '/a.txt', total: 12, id: 'abc', attempt: 1, error: 'Ошибка отправки' };
  log.transfer('failure', item);
  const queue = [{ name: item.name, id: 'queue:12', total: 12 }];
  assert.equal(log.activity([], queue)[0].type, 'retry');
  assert.equal(log.activity([], queue)[0].error, item.error);
  log.transfer('start', { ...item, id: 'def' });
  assert.equal(log.activity([], queue)[0].error, undefined);
});
test('History is bounded, account-local and has no authority over the catalog', async (t) => {
  const { lib, log } = await setup(t);
  for (let i = 0; i < 55; i++) await upload(lib, '/' + i);
  await lib.flush();
  const { history, stats, recentFiles } = log.view(lib);
  assert.equal(history.length, 50);
  assert.equal(stats.files, 55);
  assert.equal(recentFiles.length, 3);
  log.clear();
  assert.equal(lib.items.size, 56);
  assert.equal(lib.pending.size, 0);
});
test('A delayed catalog cannot mask a new failed replacement of the same path', async (t) => {
  const { lib, log } = await setup(t);
  await upload(lib, '/name.pdf', 'old', 'first');
  log.transfer('success', { id: 'first', name: '/name.pdf', queueId: 'queue:41' });
  const again = { id: 'queue:42', name: '/name.pdf', total: 2000, tries: 1 };
  const entries = log.activity([], [again]);
  assert.deepEqual(
    entries.map((x) => x.type),
    ['saving', 'retry'],
  );
  await lib.flush();
  const id = log.view(lib).history[0].id;
  assert.equal(log.reveal(lib, id), 'name.pdf');
  assert.throws(() => log.reveal(lib, '../unrelated'));
  await upload(lib, '/name.pdf', 'new', 'second');
  await lib.flush();
  assert.throws(() => log.reveal(lib, id));
  log.clear();
  assert.ok(log.view(lib).recentFiles[0].previous);
  lib.remove('/name.pdf');
  await lib.flush();
  assert.ok(log.view(lib).history[0].previous);
});
