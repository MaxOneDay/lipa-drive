'use strict';
// A separate routing policy per Telegram client, shared by its main and media DCs.
// GramJS creates a new connection of the same class on reconnect.
const net = require('node:net');
const { domainToASCII } = require('node:url');
const { randomBytes } = require('node:crypto');
const { Api } = require('telegram');
const { readBigIntFromBuffer } = require('telegram/Helpers');
const { PromisedNetSockets, Logger } = require('telegram/extensions');
const { ConnectionTCPFull } = require('telegram/network/connection');
const { ConnectionTCPMTProxyAbridged } = require('telegram/network/connection/TCPMTProxy');
const { MTProtoPlainSender } = require('telegram/network/MTProtoPlainSender');

function normalize(input = {}, saved = {}) {
  const { mode = 'auto', type = 'socks5' } = input;
  if (!['auto', 'direct', 'proxy'].includes(mode) || !['socks5', 'mtproxy'].includes(type))
    throw Error('Выберите режим подключения и тип прокси.');
  const raw = String(input.host || '')
    .trim()
    .replace(/^\[([:\da-f]+)\]$/i, '$1');
  if (!raw && mode !== 'proxy' && !input.user && !input.password && !input.secret)
    return { mode, type };
  if (!raw || /[\/\\@\s?#%]/.test(raw) || (raw.includes(':') && !net.isIPv6(raw)))
    throw Error('Введите IP или имя сервера без протокола и порта.');
  const host = net.isIP(raw) ? raw : domainToASCII(raw).toLowerCase();
  if (
    !host ||
    host.length > 253 ||
    (!net.isIP(host) &&
      !host.split('.').every((p) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p)))
  )
    throw Error('Проверьте адрес сервера.');
  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('Порт должен быть от 1 до 65535.');
  const same = type === saved.type && host === saved.host && port === saved.port && !input.clear;
  if (type === 'mtproxy') {
    const secret = String(input.secret || (same && saved.secret) || '')
      .trim()
      .toLowerCase();
    if (!/^(dd)?[0-9a-f]{32}$/.test(secret))
      throw Error(
        'Нужен секрет MTProxy из 32 шестнадцатеричных знаков, допустим префикс dd. Fake TLS (ee) не поддерживается.',
      );
    return { mode, type, host, port, secret };
  }
  const user = String(input.user || '').trim();
  const password = String(input.password || (same && user === saved.user && saved.password) || '');
  if (Buffer.byteLength(user) > 255 || Buffer.byteLength(password) > 255 || (password && !user))
    throw Error('Проверьте логин и пароль SOCKS5 (до 255 байт каждый).');
  return { mode, type, host, port, user, password };
}
function publicSettings({ mode, type, host, port, user, password, secret }) {
  return { mode, type, host, port, user, hasSecret: !!(password || secret) };
}
function routes(cfg, preferProxy) {
  if (cfg.mode === 'proxy') return ['proxy'];
  if (cfg.mode === 'direct' || !cfg.host) return ['direct'];
  return preferProxy ? ['proxy', 'direct'] : ['direct', 'proxy'];
}
function limit(promise, ms, message = 'Сервер не ответил вовремя.') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
function transport(opts, cfg, route) {
  const proxied = route === 'proxy';
  const mt = proxied && cfg.type === 'mtproxy';
  const proxy = proxied
    ? {
        ip: cfg.host,
        port: cfg.port,
        ...(mt
          ? { MTProxy: true, secret: cfg.secret }
          : { socksType: 5, username: cfg.user, password: cfg.password, timeout: 7 }),
      }
    : undefined;
  const Class = mt ? ConnectionTCPMTProxyAbridged : ConnectionTCPFull;
  return new Class({ ...opts, proxy });
}
function close(conn) {
  if (!conn) return;
  conn.disconnect().catch(() => {});
  // GramJS disconnect() is a no-op until connect() has completed.
  conn.socket?.client?.destroy();
}
async function dial(conn, ms) {
  let expired = false;
  try {
    await limit(
      conn.connect().then(() => {
        if (expired) close(conn);
      }),
      ms,
    );
  } catch (e) {
    expired = true;
    close(conn);
    throw e;
  }
}

// Test the actual Telegram protocol without a session, login or account data.
async function probe(cfg, route, target = {}) {
  const opts = {
    ip: '149.154.167.91',
    port: 80,
    dcId: 4,
    loggers: new Logger('none'),
    socket: PromisedNetSockets,
    ...target,
  };
  const conn = transport(opts, cfg, route);
  const started = Date.now();
  try {
    await dial(conn, route === 'direct' ? 5000 : 8000);
    const nonce = readBigIntFromBuffer(randomBytes(16), false, true);
    const res = await limit(
      new MTProtoPlainSender(conn, opts.loggers).send(new Api.ReqPqMulti({ nonce })),
      6000,
    );
    if (!(res instanceof Api.ResPQ) || res.nonce.neq(nonce)) throw Error('Ответ не распознан.');
    return { route, ms: Date.now() - started, ok: true };
  } catch {
    return { route, ok: false };
  } finally {
    close(conn);
  }
}

class Router {
  constructor(config = {}, onState = () => {}, factory = transport) {
    this.config = normalize(config);
    this.onState = onState;
    this.factory = factory;
    this.cooldown = new Map();
    this.active = new Set();
    this.revision = 0;
    this.closed = false;
    this.persistent = false;
    this.status = 'idle';
    this.firstReplyMs = 7000;
    this.Connection = makeConnection(this);
  }
  report(state) {
    if (this.closed) return;
    if (state === 'offline' || state === 'idle' || state === 'online') {
      const live = new Set([...this.active].filter((c) => c.ready).map((c) => c.route));
      if (live.size) state = live.size > 1 ? 'mixed' : [...live][0];
    }
    this.status = state;
    this.onState(state);
  }
  reconnect() {
    // Wake backoff without interrupting an established transfer or changing routes.
    for (const conn of this.active) if (!conn.ready) conn.wake?.();
  }
  change(config) {
    this.config = normalize(config);
    this.revision++;
    this.cooldown.clear();
    for (const c of [...this.active]) c.interrupt(false);
    this.report('idle');
  }
  stop() {
    this.closed = true;
    this.revision++;
    for (const c of [...this.active]) c.disconnect();
  }
}
function makeConnection(router) {
  return class RoutedConnection {
    constructor(opts) {
      this.opts = opts;
      this._ip = opts.ip;
      this._port = opts.port;
      this._dcId = opts.dcId;
      this._testServers = opts.testServers;
      this._log = opts.loggers;
      this.key = opts.dcId + ':' + opts.ip;
      this.stopped = false;
    }
    get _connected() {
      return this.isConnected();
    }
    isConnected() {
      return !!this.inner?.isConnected();
    }
    toString() {
      return 'Lipa Drive DC ' + this._dcId;
    }
    async connect() {
      if (this.isConnected()) return;
      this.stopped = false;
      router.active.add(this);
      let backoff = 1000;
      while (!router.closed && !this.stopped) {
        const version = router.revision;
        const cfg = router.config;
        for (const route of routes(cfg, router.cooldown.get(this.key) > Date.now())) {
          if (router.closed || this.stopped || version !== router.revision) break;
          this.route = route;
          router.report('connecting-' + route);
          const inner = router.factory(this.opts, cfg, route);
          this.inner = inner;
          try {
            await dial(inner, route === 'direct' ? 5000 : 8000);
            if (router.closed || this.stopped || version !== router.revision) {
              close(inner);
              break;
            }
            return;
          } catch {
            if (version === router.revision) this.failed();
          }
        }
        if (version !== router.revision) continue;
        router.report('offline');
        // An established mount must survive outages. Initial sign-in stays bounded.
        if (!router.persistent || this.stopped || router.closed) break;
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, backoff);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = null;
        backoff = Math.min(30000, backoff * 2);
      }
      router.active.delete(this);
      throw Error('Нет связи с Telegram. Проверьте сеть и прокси.');
    }
    failed() {
      if (this.route === 'direct') router.cooldown.set(this.key, Date.now() + 60000);
      else router.cooldown.delete(this.key);
    }
    interrupt(failure) {
      if (failure && !this.stopped) this.failed();
      clearTimeout(this.timer);
      this.timer = null;
      this.ready = false;
      this.wake?.();
      close(this.inner);
    }
    async disconnect() {
      this.stopped = true;
      this.interrupt(false);
      router.active.delete(this);
      router.report('idle');
    }
    async send(data) {
      // A filtered connection can accept TCP yet never return a Telegram packet.
      if (!this.ready && !this.timer)
        this.timer = setTimeout(() => this.interrupt(true), router.firstReplyMs);
      try {
        return await this.inner.send(data);
      } catch (e) {
        this.interrupt(true);
        throw e;
      }
    }
    async recv() {
      const current = this.inner;
      const version = router.revision;
      try {
        const result = await current.recv();
        if (current === this.inner && !this.stopped && version === router.revision)
          router.onlineAt = Date.now();
        if (!this.ready) {
          this.ready = true;
          clearTimeout(this.timer);
          this.timer = null;
          if (this.route === 'direct') router.cooldown.delete(this.key);
          router.report('online');
        }
        return result;
      } catch (e) {
        if (current === this.inner && !this.stopped && version === router.revision) {
          this.interrupt(true);
          router.report('offline');
        }
        throw e;
      }
    }
  };
}
module.exports = { Router, normalize, publicSettings, routes, probe, limit };
