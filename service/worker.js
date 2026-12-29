'use strict';
// Private JSON-lines RPC with the native host. No logs or credentials on stdout.
const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { normalize, publicSettings, probe, routes, limit } = require('./route');
const { Cloud } = require('./cloud');
const { legacyLabels } = require('./names');
const { Bridge, Finder, isFinderInfo } = require('./bridge');
const { Library, saveJson, seal, unlock } = require('./library');
const { Activity } = require('./activity');
const output = (data) => process.stdout.write(JSON.stringify(data) + '\n');
console.log = console.info = console.warn = () => {};
process.umask(0o077);
const location = path.join(os.homedir(), 'Lipa Drive');
let root, configFile, key, cfg, cloud, library, bridge, finder, log, answer, retry;
let phase = 'idle',
  qr = '',
  problem = '',
  busy = false,
  closing = false,
  scheduled;
function save(delta = {}) {
  const next = { ...cfg, ...delta };
  const encrypted = seal(Buffer.from(JSON.stringify(next)), key);
  saveJson(configFile, { v: 1, box: encrypted.toString('base64') });
  cfg = next;
}
function explain(e) {
  const msg = String(e.errorMessage || e.message || '');
  if (/FLOOD|Too many/i.test(msg)) return 'Telegram попросил подождать. Повторите попытку позже.';
  if (/API_ID|APP_ID/.test(msg)) return 'Проверьте API ID и API Hash на my.telegram.org.';
  if (/PHONE_CODE/.test(msg)) return 'Код неверный или устарел. Запросите новый.';
  if (/PHONE_NUMBER/.test(msg)) return 'Проверьте номер телефона и код страны.';
  if (/PASSWORD_HASH_INVALID/.test(msg)) return 'Неверный пароль двухэтапной авторизации.';
  if (/ENOSPC/.test(msg)) return 'Недостаточно места для кэша.';
  if (/^[А-ЯЁа-яё]/.test(msg)) return msg.slice(0, 200);
  return 'Не удалось выполнить операцию. Проверьте соединение и повторите попытку.';
}
function menuSummary(s) {
  if (s.queueError || s.problem || s.activity.some((x) => x.type === 'retry'))
    return 'Требуется внимание';
  if (s.route === 'offline') return 'Нет связи с Telegram';
  if (s.phase !== 'ready') return s.phase === 'idle' ? 'Требуется вход' : 'Подключаемся…';
  if (s.activity.length) return 'В работе · ' + s.activity.length;
  if (s.deleting) return 'Удаляем из Telegram…';
  if (s.saving) return 'Сохраняем каталог…';
  if (!s.mounted) return 'Диск отключён';
  if (!s.checkedAt) return 'Проверяем очередь…';
  const at = s.history[0]?.at;
  if (!at) return 'Диск подключён';
  const when = new Date(at);
  const today = when.toDateString() === new Date().toDateString();
  const time = today
    ? when.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
    : when.toLocaleDateString('ru');
  return 'Последняя операция · ' + time;
}
function state() {
  const view = log?.view(library) || {
    stats: { files: 0, dirs: 0, bytes: 0 },
    history: [],
    recentFiles: [],
  };
  const queue = (finder?.queue || []).filter((x) => !isFinderInfo(x.name));
  const activity =
    log?.activity(bridge?.active.values() || [], queue, finder?.checkedAt || 0) || [];
  const snapshot = {
    ...view,
    phase,
    qr,
    activity,
    onlineAt: cloud?.router.onlineAt || 0,
    checkedAt: finder?.checkedAt || 0,
    queueError: finder?.ready ? finder.queueError || '' : '',
    savedAt: log?.savedAt || 0,
    historyError: log?.problem || '',
    catalogError: library?.error || '',
    problem: library?.error || problem || log?.problem || '',
    hasApi: !!cfg.id,
    mounted: !!finder?.ready,
    location,
    autoMount: cfg.autoMount !== false,
    customCache: !!cfg.cache,
    cache: cfg.cache || path.join(root, 'cache'),
    route: cloud?.router.status || 'idle',
    network: publicSettings(cfg.network),
    user: cloud?.display || '',
    saving: !!(library?.dirty || library?.saving),
    deleting: library?.pending.size || 0,
    encrypted: !!library?.encrypted,
    locked: !!(library?.vault && !library.key),
    busy,
  };
  return { ...snapshot, menu: menuSummary(snapshot) };
}
function notify() {
  if (scheduled || closing) return;
  scheduled = setTimeout(() => {
    scheduled = null;
    if (!closing) output({ event: 'state', data: state() });
  }, 60);
}
async function mount() {
  if (phase !== 'ready' || busy) throw Error('Дождитесь подключения к Telegram.');
  if (finder.ready) return;
  busy = true;
  problem = '';
  notify();
  try {
    if (cfg.cache?.startsWith('/Volumes/')) {
      const volume = cfg.cache.split('/').slice(0, 3).join('/');
      if (!fs.existsSync(volume))
        throw Error('Подключите внешний диск с кэшем или выберите другую папку.');
    }
    await finder.attach(path.join(state().cache, cloud.user, cloud.id));
  } catch (e) {
    problem = explain(e);
    await finder.detach().catch(() => {});
    throw e;
  } finally {
    busy = false;
    notify();
  }
}
async function drain() {
  if (busy) throw Error('Дождитесь завершения операции.');
  if (finder) await finder.poll(true);
  if (
    finder?.queue.length &&
    finder.queue.every((file) => isFinderInfo(file.name)) &&
    !bridge?.active.size
  ) {
    // Let local Finder writes finish before disconnecting. Keep the same
    // strict queue checks and never discard a pending user upload.
    for (let i = 0; i < 8 && finder?.queue.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await finder?.poll(true);
    }
    if (finder?.queue.length && finder.queue.every((file) => isFinderInfo(file.name)))
      throw Error('Finder ещё сохраняет настройки папки. Повторите через несколько секунд.');
  }
  if (finder?.queue.length || bridge?.active.size)
    throw Error('В очереди есть файлы. Дождитесь окончания передачи.');
  if (library) {
    const files = library;
    const publishing = files.dirty || files.saving || files.pending.size;
    await limit(files.flush(), 14000, 'Каталог пока не сохранён. Проверьте подключение.');
    // Finder may accept another write while Telegram confirms the snapshot.
    if (publishing && finder) await finder.poll(true);
    if (
      files !== library ||
      finder?.queue.length ||
      bridge?.active.size ||
      files.dirty ||
      files.saving ||
      files.pending.size
    )
      throw Error('Появились новые изменения. Дождитесь их сохранения.');
  }
}
async function discard() {
  clearTimeout(retry);
  phase = 'idle';
  qr = '';
  answer?.reject(Error('Отменено.'));
  answer = null;
  const old = cloud;
  cloud = null;
  if (library) {
    clearTimeout(library.timer);
    library.clearCache();
  }
  log?.close();
  log = null;
  library = null;
  await bridge?.close();
  bridge = null;
  finder = null;
  await old?.stop().catch(() => {});
  notify();
}
async function launch(kind, phone) {
  if (cloud || !cfg.id || closing) return;
  problem = '';
  phase = kind === 'resume' ? 'resume' : 'connecting';
  const client = (cloud = new Cloud(cfg, notify));
  notify();
  try {
    await client.start();
    if (cloud !== client) return;
    if (kind !== 'resume') {
      await client.authenticate(kind, phone, (step, image) => {
        if (cloud !== client) throw Error('Отменено.');
        phase = step;
        qr = image || '';
        notify();
        if (step !== 'qr')
          return new Promise((resolve, reject) => {
            answer = { resolve, reject };
          });
      });
    }
    if (cloud !== client) return;
    phase = 'opening';
    qr = '';
    notify();
    const identity = await client.open();
    if (cloud !== client) return;
    save(identity);
    phase = 'catalog';
    notify();
    const filename = path.join(root, 'catalog-' + client.user + '-' + client.id + '.json');
    const activity = new Activity(filename + '.activity', key, notify);
    const files = new Library(client, filename, notify, (event, data) => {
      try {
        activity.event(event, data);
      } catch {
        // Diagnostics must never undo a successful local or remote commit.
        activity.problem = 'Не удалось обновить историю на этом Mac.';
        notify();
      }
    });
    await files.refresh(true);
    if (cloud !== client) return;
    if (cfg.fileKey && files.vault) {
      const digest = require('node:crypto')
        .createHash('sha256')
        .update(Buffer.from(cfg.fileKey, 'base64'))
        .digest('hex');
      if (digest === files.vault.check) files.key = Buffer.from(cfg.fileKey, 'base64');
    }
    activity.restore(files);
    library = files;
    log = activity;
    bridge = new Bridge(library, notify, (event, item) => activity.transfer(event, item));
    await bridge.start();
    finder = new Finder(path.join(__dirname, '..', 'rclone'), location, bridge, notify);
    phase = 'ready';
    problem = '';
    notify();
    if (cfg.autoMount !== false) await mount().catch(() => {});
  } catch (e) {
    if (cloud !== client) return;
    problem = explain(e);
    const revoked = /SESSION_REVOKED|AUTH_KEY_UNREGISTERED|SESSION_EXPIRED|USER_DEACTIVATED/.test(
      e.errorMessage || '',
    );
    if (revoked) {
      save({ session: null, channel: null, owner: null, fileKey: null });
      problem = 'Сессия завершена. Войдите заново.';
    }
    await discard();
    if (cfg.session && !closing) {
      phase = 'resume';
      retry = setTimeout(() => launch('resume'), 15000);
    }
    notify();
  }
}
async function command(action, arg) {
  switch (action) {
    case 'state':
      return state();
    case 'probe': {
      const data = normalize(arg, cfg.network);
      return Promise.all(routes(data, false).map((r) => probe(data, r)));
    }
    case 'saveNetwork': {
      const network = normalize(arg, cfg.network);
      if (JSON.stringify(cfg.network) !== JSON.stringify(network)) {
        save({ network });
        cloud?.router.change(network);
        if (phase === 'resume' && !cloud) {
          clearTimeout(retry);
          void launch('resume');
        }
      }
      return publicSettings(network);
    }
    case 'key': {
      if (cfg.session || cloud) throw Error('Сначала выйдите из аккаунта.');
      if (
        !/^[1-9]\d{4,9}$/.test(arg.id) ||
        Number(arg.id) > 2147483647 ||
        !/^[a-f0-9]{32}$/i.test(arg.hash)
      )
        throw Error('Проверьте API ID и API Hash.');
      save({ id: Number(arg.id), hash: arg.hash });
      problem = '';
      break;
    }
    case 'phone':
    case 'qr':
      if (phase !== 'idle' || cfg.session) throw Error('Вход уже выполняется.');
      if (action === 'phone' && !/^\+\d{7,15}$/.test(arg))
        throw Error('Введите номер с кодом страны.');
      void launch(action, arg);
      break;
    case 'code':
    case 'password':
      if (!answer || phase !== action || !arg) throw Error('Повторите вход.');
      answer.resolve(arg);
      answer = null;
      phase = 'connecting';
      break;
    case 'resetLogin':
      if (cfg.session || ['ready', 'opening', 'catalog'].includes(phase))
        throw Error('Дождитесь входа.');
      await discard();
      problem = '';
      break;
    case 'mount':
      await mount();
      break;
    case 'unmount':
      await drain();
      await finder.detach();
      break;
    case 'openDrive':
      if (!finder?.ready) throw Error('Диск отключён.');
      return location;
    case 'autoMount':
      save({ autoMount: !!arg });
      break;
    case 'cache':
      if (finder?.child || busy) throw Error('Сначала отключите диск.');
      if (arg && (arg === location || arg.startsWith(location + '/')))
        throw Error('Выберите папку вне Lipa Drive.');
      save({ cache: arg ? path.join(arg, 'Lipa Drive Cache') : null });
      break;
    case 'encryption':
      if (!library) throw Error('Сначала войдите в Telegram.');
      await drain();
      await library.setEncryption(arg.enabled, arg.password);
      save({ fileKey: library.key?.toString('base64') });
      break;
    case 'labelLegacy': {
      if (phase !== 'ready' || busy) throw Error('Дождитесь подключения диска.');
      await drain();
      if (!library || !cloud || busy) throw Error('Дождитесь подключения диска.');
      busy = true;
      notify();
      try {
        return await cloud.labelLegacy(legacyLabels(library.items));
      } finally {
        busy = false;
        notify();
      }
    }
    case 'revealFile': {
      if (!finder?.ready || !log || !library) throw Error('Диск отключён.');
      return log.reveal(library, arg);
    }
    case 'openMessage': {
      if (!log || !library || phase !== 'ready' || !cloud?.id)
        throw Error('Дождитесь подключения диска.');
      return { channel: cloud.id, post: log.message(library, arg) };
    }
    case 'clearHistory':
      if (!log) throw Error('Дождитесь подключения диска.');
      log.clear();
      break;
    case 'retry': {
      if (!library || phase !== 'ready' || busy) throw Error('Дождитесь подключения диска.');
      const files = library;
      const drive = finder;
      cloud.router.reconnect?.();
      if (drive?.ready) await drive.retry();
      if (files !== library) throw Error('Диск отключён.');
      if (files.error || files.dirty || files.pending.size) {
        await limit(
          files.flush(),
          14000,
          'Ждём подтверждения от Telegram. Оставьте диск подключённым.',
        );
      }
      break;
    }
    case 'sync': {
      if (!library || phase !== 'ready') throw Error('Дождитесь подключения диска.');
      const files = library;
      await drain();
      if (files !== library) throw Error('Диск отключён.');
      await files.refresh();
      if (files === library && !files.dirty) log.savedAt = Date.now();
      break;
    }
    case 'logout':
      if (!cfg.session) throw Error('Активного сеанса нет.');
      await drain();
      await finder?.detach();
      if (cloud && phase === 'ready') {
        const { Api } = require('telegram');
        await limit(cloud.client.invoke(new Api.auth.LogOut()), 15000);
      }
      save({ owner: null, session: null, channel: null, fileKey: null });
      await discard();
      problem = '';
      break;
    case 'shutdown':
      if (!arg) await drain();
      closing = true;
      try {
        await finder?.detach();
        await discard();
      } catch (e) {
        closing = false;
        throw e;
      }
      break;
    default:
      throw Error('Команда недоступна.');
  }
  return state();
}
function boot(input) {
  root = input.path;
  key = Buffer.from(input.key);
  configFile = path.join(root, 'settings.json');
  if (key.length !== 32) throw Error('Не удалось получить ключ настроек.');
  cfg = {};
  if (fs.existsSync(configFile)) {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    cfg = JSON.parse(unlock(Buffer.from(raw.box, 'base64'), key).toString('utf8'));
  }
  cfg.network = normalize(cfg.network);
  if (cfg.session) void launch('resume');
}
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let startupError;
input.on('line', async (line) => {
  let id;
  try {
    const msg = JSON.parse(line);
    if (msg.init && !root) {
      try {
        boot(msg.init);
      } catch {
        startupError = 'Не удалось прочитать настройки. Проверьте Связку ключей.';
      }
      return;
    }
    id = msg.id;
    if (startupError && msg.action !== 'shutdown') throw Error(startupError);
    const data = await command(msg.action, msg.arg);
    output({ id, data });
    notify();
  } catch (e) {
    output({ id, error: explain(e) });
  }
});
input.on('close', async () => {
  closing = true;
  await limit(
    (async () => {
      await finder?.detach();
      await discard();
    })(),
    12000,
  ).catch(() => {});
  process.exit(0);
});
process.stdout.on('error', () => input.close());
