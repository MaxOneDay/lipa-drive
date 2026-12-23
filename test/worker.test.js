'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const { once } = require('node:events');
const { Cloud } = require('../service/cloud');
const { CHUNK } = require('../service/library');
test(
  'Large blocks go through the real GramJS uploader without filesystem paths',
  { timeout: 15000 },
  async () => {
    const cloud = new Cloud({ id: 12345, hash: 'a'.repeat(32) }, () => {});
    const data = randomBytes(CHUNK + 28);
    const parts = [];
    cloud.client.getSender = async () => ({
      send: async (request) => {
        parts[request.filePart] = request.bytes;
      },
    });
    cloud.client.sendFile = async (_peer, { file }) => {
      assert.equal(file.name, 'block.bin');
      assert.equal(file.parts, parts.length);
      return { id: 123, media: { document: { size: data.length } } };
    };
    assert.equal(await cloud.put(data), 123);
    assert.deepEqual(Buffer.concat(parts), data);
    await cloud.stop();
  },
);
test('Settings round trip, worker redaction and wrong key handling', { timeout: 12000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lipa-config-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const key = [...randomBytes(32)];
  const password = randomBytes(16).toString('hex');
  async function boot(key) {
    const worker = spawn(process.execPath, ['service/worker.js'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = readline.createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
    const write = (packet) => worker.stdin.write(JSON.stringify(packet) + '\n');
    write({ init: { key, path: dir } });
    let id = 0;
    async function call(action, arg) {
      write({ id: ++id, action, arg });
      for (;;) {
        const { value } = await lines.next();
        assert.ok(value);
        assert.equal(value.includes(password), false);
        const msg = JSON.parse(value);
        if (msg.id === id) return msg;
      }
    }
    const close = async () => {
      worker.stdin.end();
      await once(worker, 'exit');
    };
    t.after(() => {
      if (worker.exitCode == null) worker.kill();
    });
    return { call, close };
  }
  let worker = await boot(key);
  assert.equal((await worker.call('state')).data.network.mode, 'auto');
  assert.equal(
    (await worker.call('saveNetwork', { host: '127.0.0.1', port: 1080, user: 'test', password })).data
      .hasSecret,
    true,
  );
  assert.ok((await worker.call('key', { id: '12345', hash: password })).data.hasApi);
  await worker.close();
  const raw = await fs.readFile(path.join(dir, 'settings.json'), 'utf8');
  assert.equal(raw.includes(password), false);
  worker = await boot(key);
  const info = (await worker.call('state')).data;
  assert.ok(info.hasApi && info.network.hasSecret);
  assert.equal(info.network.password, undefined);
  await worker.close();
  worker = await boot([...randomBytes(32)]);
  assert.ok((await worker.call('state')).error);
  assert.ok((await worker.call('saveNetwork', { mode: 'direct' })).error);
  await worker.close();
  assert.equal(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'), raw);
});
test('A phone with no existing account cannot trigger automatic sign-up', async (t) => {
  const { Api } = require('telegram');
  const cloud = new Cloud({ id: 12345, hash: 'a'.repeat(32) }, () => {});
  t.after(() => cloud.stop());
  const requests = [];
  cloud.client.sendCode = async () => ({ phoneCodeHash: 'local' });
  cloud.client.invoke = async (request) => {
    requests.push(request.className);
    assert.ok(request instanceof Api.auth.SignIn);
    return new Api.auth.AuthorizationSignUpRequired({});
  };
  await assert.rejects(
    cloud.authenticate('phone', '+12025550123', () => '12345'),
    /существующего аккаунта/,
  );
  assert.deepEqual(requests, ['auth.SignIn']);
});
test('A storage channel with other subscribers or a linked group is rejected', async (t) => {
  const { Api } = require('telegram');
  const cloud = new Cloud({ id: 12345, hash: 'a'.repeat(32) }, () => {});
  t.after(() => cloud.stop());
  cloud.client.getMe = async () => ({ id: 12 });
  cloud.client.iterDialogs = async function* () {
    yield { entity: new Api.Channel({ title: 'Lipa Drive', creator: true, broadcast: true, id: 17 }) };
  };
  for (const flags of [{ participantsCount: 2 }, { participantsCount: 1, linkedChatId: 7 }]) {
    cloud.client.invoke = async (request) => {
      assert.ok(request instanceof Api.channels.GetFullChannel);
      return { fullChat: { about: 'lipa.drive/files/v1', ...flags } };
    };
    await assert.rejects(cloud.open(), /приватность/);
    assert.equal(cloud.peer, undefined);
  }
});
