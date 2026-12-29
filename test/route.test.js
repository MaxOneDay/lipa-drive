'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Router, normalize, publicSettings, routes, probe, limit } = require('../service/route');
const { PromisedNetSockets, Logger } = require('telegram/extensions');
const { FullPacketCodec } = require('telegram/network/connection/TCPFull');
const { Cloud } = require('../service/cloud');
const proxy = {
  mode: 'auto',
  type: 'socks5',
  host: 'localhost',
  port: 1080,
  user: 'user',
  password: 'pass',
};
const opts = {
  ip: '127.0.0.1',
  port: 1,
  dcId: 4,
  socket: PromisedNetSockets,
  loggers: new Logger('none'),
};
test('Settings keep secrets in the main process, scoped to the same endpoint', () => {
  const snapshot = publicSettings(normalize(proxy));
  assert.equal(snapshot.password, undefined);
  assert.equal(normalize(snapshot, proxy).password, 'pass');
  assert.equal(normalize({ ...snapshot, host: 'another.example' }, proxy).password, '');
  assert.equal(normalize({ ...snapshot, user: 'other' }, proxy).password, '');
  assert.throws(() => normalize({ ...proxy, host: 'x/y' }));
  assert.throws(() => normalize({ ...proxy, port: -1 }));
  assert.throws(() => normalize({ mode: 'proxy' }));
  assert.throws(() => normalize({ ...proxy, type: 'mtproxy', secret: 'ee' }));
  assert.equal(
    normalize({ ...proxy, type: 'mtproxy', secret: 'dd' + 'ab'.repeat(16) }).secret.length,
    34,
  );
  assert.deepEqual(routes(normalize({}), false), ['direct']);
  assert.deepEqual(routes({ ...proxy, mode: 'proxy' }, false), ['proxy']);
  assert.deepEqual(routes({ ...proxy, mode: 'direct' }, true), ['direct']);
});
function fake(routesUsed, policy) {
  return (options, config, route) => {
    routesUsed.push(route);
    let ok = false,
      reject;
    return {
      async connect() {
        if (!policy(route)) throw Error('refused');
        ok = true;
      },
      isConnected: () => ok,
      async disconnect() {
        ok = false;
        if (reject) reject(Error('closed'));
      },
      async send() {},
      async recv() {
        return new Promise((_, f) => {
          reject = f;
        });
      },
    };
  };
}
test('Direct success, silent peer timeout, reconnect through proxy and recovery', async () => {
  const used = [],
    states = [];
  const router = new Router(
    proxy,
    (s) => states.push(s),
    fake(used, () => true),
  );
  router.firstReplyMs = 20;
  const c = new router.Connection(opts);
  await c.connect();
  assert.deepEqual(used, ['direct']);
  await c.send('hello');
  await assert.rejects(limit(c.recv(), 350), /closed/);
  const c2 = new c.constructor(opts);
  await c2.connect();
  assert.deepEqual(used, ['direct', 'proxy']);
  await c2.disconnect();
  router.cooldown.set(c.key, Date.now() - 1);
  const c3 = new router.Connection(opts);
  await c3.connect();
  assert.deepEqual(used, ['direct', 'proxy', 'direct']);
  router.stop();
  assert.equal(c3.isConnected(), false);
});
test('Both down, retry with existing client, no connection in forced mode leaks to direct', async () => {
  const used = [];
  let available = false;
  const router = new Router(
    { ...proxy, mode: 'proxy' },
    () => {},
    fake(used, () => available),
  );
  router.persistent = true;
  const c = new router.Connection(opts);
  const trying = c.connect();
  await new Promise((resolve) => setTimeout(resolve, 50));
  available = true;
  await limit(trying, 2000);
  assert.deepEqual(used, ['proxy', 'proxy']);
  router.stop();
});
test('Explicit change reconfigures a live connection', async () => {
  const used = [];
  const router = new Router(
    proxy,
    () => {},
    fake(used, () => true),
  );
  const c = new router.Connection(opts);
  await c.connect();
  const waiting = c.recv();
  router.change({ ...proxy, mode: 'proxy' });
  await assert.rejects(waiting, /closed/);
  const next = new c.constructor(opts);
  await next.connect();
  assert.equal(next.route, 'proxy');
  router.stop();
});
test('GramJS uses the selected transport for Telegram sessions', async () => {
  const tg = new Cloud({ id: 12345, hash: 'a'.repeat(32), network: proxy }, () => {});
  assert.equal(tg.client._connection, tg.router.Connection);
  assert.equal(tg.client._securityChecks, true);
  await tg.stop();
});
async function listen(t, fn) {
  const sockets = new Set();
  const s = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => sockets.delete(sock));
    fn(sock);
  });
  await new Promise((resolve, reject) => {
    s.once('error', reject);
    s.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    for (const sock of sockets) sock.destroy();
    s.close();
  });
  return s.address().port;
}
test('Real loopback SOCKS5 + GramJS frames after TCP refusal, then midstream disconnect', async (t) => {
  const seen = [];
  const port = await listen(t, (sock) => {
    sock.once('data', (greeting) => {
      assert.equal(greeting[0], 5);
      sock.write(Buffer.from([5, 0]));
      sock.once('data', (request) => {
        assert.equal(request[1], 1);
        assert.equal(request.readUInt16BE(request.length - 2), 1);
        sock.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 1]));
        sock.once('data', (packet) => {
          assert.equal(packet.subarray(8, -4).toString(), 'ping');
          sock.end(new FullPacketCodec().encodePacket(Buffer.from('pong')));
        });
      });
    });
  });
  const router = new Router({ host: '127.0.0.1', port }, (x) => seen.push(x));
  const c = new router.Connection(opts);
  await c.connect();
  assert.equal(c.route, 'proxy');
  await c.send(Buffer.from('ping'));
  assert.equal((await limit(c.recv(), 2000)).toString(), 'pong');
  assert.ok(seen.includes('proxy'));
  await assert.rejects(limit(c.recv(), 2000), /connected|closed/i);
  assert.equal(router.status, 'offline');
  router.stop();
});
test('Real TCP interruption causes the next sender to prefer proxy even while TCP port is listening', async (t) => {
  const remote = await listen(t, (sock) => sock.once('data', () => sock.end()));
  const mt = await listen(t, (sock) =>
    sock.once('data', (x) => {
      assert.ok(x.length >= 64);
    }),
  );
  const router = new Router({ type: 'mtproxy', host: '127.0.0.1', port: mt, secret: '11'.repeat(16) });
  const one = new router.Connection({ ...opts, port: remote });
  await one.connect();
  assert.equal(one.route, 'direct');
  await one.send(Buffer.from('ping'));
  await assert.rejects(limit(one.recv(), 1500), /closed|connected/i);
  await one.disconnect();
  const two = new one.constructor({ ...opts, port: remote });
  await two.connect();
  assert.equal(two.route, 'proxy');
  assert.equal(two.inner._port, mt);
  assert.equal(two._port, remote);
  router.stop();
});
test('Connectivity test rejects a non-Telegram response', async (t) => {
  const port = await listen(t, (sock) => sock.once('data', () => sock.end()));
  assert.deepEqual(await probe({}, 'direct', { port, ip: '127.0.0.1' }), {
    route: 'direct',
    ok: false,
  });
});
