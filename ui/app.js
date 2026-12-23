'use strict';
const $ = (id) => document.getElementById(id);
const show = (id, yes) => {
  $(id).hidden = !yes;
};
const text = (id, value) => {
  $(id).textContent = value;
};
const read = (id) => $(id).value;
const tabs = [...document.querySelectorAll('nav button')];
let current = 'disk',
  s,
  editKey = false,
  phone = false,
  networkLoaded = false,
  noticeTimer,
  dialogAction;
const routeLabels = {
  idle: 'Нет подключения',
  'connecting-direct': 'Проверяем сеть…',
  'connecting-proxy': 'Подключаем прокси…',
  direct: 'Напрямую',
  proxy: 'Через прокси',
  offline: 'Нет связи',
  mixed: 'Два маршрута',
};
const modes = { auto: 'Автоматически', direct: 'Напрямую', proxy: 'Только прокси' };
const format = (n) => {
  const i = Math.min(4, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)));
  return (
    (n / 1024 ** i).toLocaleString('ru', { maximumFractionDigits: 1 }) +
    ' ' +
    ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'][i]
  );
};
function error(msg) {
  text('error', msg || '');
  show('error', !!msg);
  if (msg) $('scroll').scrollTop = 0;
}
function notify(msg) {
  text('notice', msg);
  show('notice', true);
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => show('notice', false), 3000);
}
function run(fn) {
  return async (event) => {
    event?.preventDefault();
    error('');
    const button = event?.submitter || event?.currentTarget;
    if (button?.tagName === 'BUTTON') button.disabled = true;
    try {
      await fn(event);
    } catch (e) {
      error(typeof e === 'string' ? e : e.message);
    } finally {
      if (button?.tagName === 'BUTTON') button.disabled = false;
      if (s) updateButtons();
    }
  };
}
async function call(action, arg = null) {
  const result = await window.__TAURI__.core.invoke('drive', { action, arg });
  if (result?.phase) render(result);
  return result;
}
function page(name) {
  current = name;
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('selected', active);
    tab.setAttribute('aria-pressed', String(active));
    show(tab.dataset.tab, active);
    if (active) text('title', tab.textContent);
  }
  $('scroll').scrollTop = 0;
  error(name === 'disk' ? s?.problem : '');
}
for (const tab of tabs) tab.onclick = () => page(tab.dataset.tab);
$('indicator').onclick = $('setupNetwork').onclick = () => page('connection');
const mode = () => document.querySelector('[name="mode"]:checked').value;
function describe() {
  const m = mode(),
    mt = read('type') === 'mtproxy';
  text(
    'explain',
    {
      auto: 'Сначала подключаемся к Telegram напрямую. Если ответа нет, пробуем ваш прокси. Без адреса прокси доступно только прямое подключение.',
      direct: 'Lipa Drive связывается с Telegram напрямую. Сохранённый прокси не используется.',
      proxy:
        'Все подключения Lipa Drive к Telegram идут через этот сервер. Если он недоступен, приложение ждёт восстановления связи.',
    }[m],
  );
  show('proxyFields', m !== 'direct');
  show('userRow', !mt);
  $('proxyFields')
    .querySelectorAll('input,select')
    .forEach((el) => {
      el.disabled = m === 'direct';
    });
  $('host').required = m === 'proxy';
  text('secretLabel', mt ? 'Секрет' : 'Пароль');
  text(
    'secretHint',
    mt
      ? 'Секрет из 32 шестнадцатеричных знаков. Поддерживается префикс dd. Fake TLS (ee) пока недоступен.'
      : 'Укажите доверенный сервер. Логин и пароль нужны, только если прокси требует авторизации.',
  );
  const saved = s?.network;
  const keep =
    saved?.hasSecret &&
    saved.type === read('type') &&
    saved.host === read('host').trim() &&
    saved.port === Number(read('port')) &&
    (mt || saved.user === read('user').trim());
  $('secret').placeholder = keep ? 'Сохранён' : mt ? 'Введите секрет' : 'Необязательно';
  show('forget', !!saved?.host);
}
function fill(cfg) {
  document.querySelector('[name="mode"][value="' + cfg.mode + '"]').checked = true;
  $('type').value = cfg.type;
  $('host').value = cfg.host || '';
  $('port').value = cfg.port || 1080;
  $('user').value = cfg.user || '';
  $('secret').value = '';
  networkLoaded = true;
  $('checks').replaceChildren();
  describe();
}
function network() {
  if (mode() === 'direct') return { ...s.network, mode: 'direct' };
  const mt = read('type') === 'mtproxy';
  return {
    mode: mode(),
    type: read('type'),
    host: read('host'),
    port: Number(read('port')),
    user: mt ? '' : read('user'),
    [mt ? 'secret' : 'password']: read('secret'),
  };
}
$('proxyForm').oninput = () => {
  $('checks').replaceChildren();
  describe();
};
$('type').onchange = () => {
  $('secret').value = '';
  $('port').value = read('type') === 'mtproxy' ? 443 : 1080;
  describe();
};
$('test').onclick = run(async () => {
  if (!$('proxyForm').reportValidity()) return;
  const draft = network();
  text('checks', 'Ждём ответ от Telegram…');
  try {
    const rows = await call('probe', draft);
    if (JSON.stringify(network()) !== JSON.stringify(draft)) return;
    $('checks').replaceChildren(
      ...rows.map((r) => {
        const el = document.createElement('span');
        el.textContent =
          (r.route === 'direct' ? 'Напрямую' : 'Прокси') + ' · ' + (r.ok ? r.ms + ' мс' : 'нет ответа');
        if (!r.ok) el.className = 'fail';
        return el;
      }),
    );
  } catch (e) {
    text('checks', '');
    throw e;
  }
});
async function saveNetwork(data) {
  const next = await call('saveNetwork', data);
  s.network = next;
  fill(next);
  notify('Настройки подключения сохранены');
}
$('proxyForm').onsubmit = run(() => saveNetwork(network()));
$('forget').onclick = () =>
  dialog(
    'Забыть прокси?',
    'Сервер и данные входа будут удалены из настроек. Останется прямое подключение.',
    () => saveNetwork({ mode: 'auto' }),
    'Забыть',
  );
function transfers(activity) {
  const rows = activity.map((item) => {
    const row = document.createElement('div'),
      label = document.createElement('div'),
      n = document.createElement('span');
    row.className = 'transfer';
    label.textContent =
      { waiting: 'В очереди', upload: 'Загрузка', download: 'Чтение' }[item.type] + ' · ' + item.name;
    label.title = item.name;
    const bar = document.createElement('progress');
    if (item.total && item.done) {
      bar.max = item.total;
      bar.value = item.done;
    }
    label.append(bar);
    n.textContent = format(item.done) + ' / ' + format(item.total);
    row.append(label, n);
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.textContent = 'Нет активных передач';
    empty.className = 'row';
    rows.push(empty);
  }
  $('activity').replaceChildren(...rows);
}
function updateButtons() {
  $('open').disabled = s.busy;
  $('sync').disabled = s.busy;
  $('labelLegacy').disabled = s.phase !== 'ready' || s.busy;
  $('disconnect').disabled = s.busy;
  $('getQr').disabled = s.phase !== 'idle';
  $('usePhone').disabled = s.phase !== 'idle';
  $('encrypt').disabled = s.phase !== 'ready';
  $('cache').disabled = s.mounted;
  $('resetCache').disabled = s.mounted;
  $('changeKey').disabled = s.phase !== 'idle';
  $('signout').disabled = s.busy;
}
function render(next) {
  const previous = s;
  s = next;
  if (!networkLoaded) fill(s.network);
  text('version', '0.1.2 · бета');
  text('route', routeLabels[s.route] || 'Подключаемся…');
  text(
    'modeLabel',
    s.network.mode === 'auto' && !s.network.host ? 'Прокси не задан' : modes[s.network.mode],
  );
  $('dot').className =
    'dot ' +
    (['direct', 'mixed', 'proxy'].includes(s.route)
      ? 'ok'
      : s.route === 'offline'
        ? 'bad'
        : s.route === 'idle'
          ? ''
          : 'busy');
  const ready = s.phase === 'ready',
    waiting = ['resume', 'opening', 'connecting'].includes(s.phase);
  const keys = !s.hasApi || editKey;
  const step = { code: 'Код Telegram', password: 'Пароль 2FA', idle: phone ? 'Номер телефона' : '' }[
    s.phase
  ];
  show('home', ready);
  show('waiting', waiting);
  show('keys', !ready && keys);
  show('welcome', !ready && !waiting && s.phase !== 'qr');
  show('login', !ready && !waiting && !keys);
  show('start', !step && s.phase !== 'qr');
  show('auth', !!step);
  show('qrPanel', s.phase === 'qr');
  show('setupNetwork', !ready);
  text('setupNetwork', s.network.host ? 'Настройки подключения' : 'Настроить прокси');
  if (s.phase === 'qr' && s.qr) {
    $('qr').src = s.qr;
    show('qr', true);
    text(
      'qrHint',
      'В Telegram на телефоне откройте «Настройки» → «Устройства» → «Подключить устройство».',
    );
  } else {
    $('qr').removeAttribute('src');
    show('qr', false);
  }
  text('waitText', s.phase === 'opening' ? 'Открываем закрытый канал…' : 'Подключаемся к Telegram…');
  if (step) {
    text('prompt', step);
    $('value').type = s.phase === 'password' ? 'password' : s.phase === 'idle' ? 'tel' : 'text';
    $('value').placeholder = s.phase === 'idle' ? '+7 900 000 00 00' : '';
    text('submitLogin', s.phase === 'idle' ? 'Получить код' : 'Войти');
    if (previous?.phase !== s.phase) {
      $('value').value = '';
      if (current === 'disk') $('value').focus();
    }
  }
  text('folder', s.location);
  text('owner', s.user);
  text('open', s.mounted ? 'Открыть в Finder' : s.busy ? 'Подключаем…' : 'Подключить диск');
  show('disconnect', s.mounted);
  text('diskStatus', s.mounted ? 'Подключён' : 'Отключён');
  text('counts', 'Файлов — ' + s.stats.files + ' · Папок — ' + s.stats.dirs);
  text('bytes', format(s.stats.bytes));
  text(
    'saved',
    s.deleting
      ? 'Удаляем из Telegram · ' + s.deleting
      : s.saving
        ? 'Сохраняем каталог…'
        : s.activity.length
          ? 'Есть активные передачи'
          : 'Нет несохранённых изменений',
  );
  if (ready) transfers(s.activity);
  $('autoMount').checked = s.autoMount;
  text('cachePath', s.cache);
  show('resetRow', s.customCache);
  text('encryptLabel', s.locked ? 'Нужен пароль' : s.encrypted ? 'Включено' : 'Выключено');
  text('encrypt', s.locked ? 'Разблокировать…' : s.encrypted ? 'Выключить…' : 'Включить…');
  text('account', s.user || (s.hasApi ? 'Ключи сохранены' : 'Ключи не заданы'));
  show('signout', ready || s.phase === 'resume');
  show('changeKey', !ready && s.phase !== 'resume');
  if (current === 'disk' && (previous?.problem !== s.problem || previous?.locked !== s.locked))
    error(s.problem || (s.locked ? 'В настройках разблокируйте зашифрованные файлы.' : ''));
  updateButtons();
}
$('getKey').onclick = run(() => call('developer'));
$('keys').onsubmit = run(async () => {
  await call('key', { id: read('apiId').trim(), hash: read('apiHash').trim() });
  editKey = false;
  $('keys').reset();
  render(s);
});
$('changeKey').onclick = () => {
  editKey = true;
  page('disk');
  render(s);
  $('apiId').focus();
};
$('getQr').onclick = run(() => call('qr'));
$('usePhone').onclick = () => {
  phone = true;
  render(s);
  $('value').focus();
};
$('auth').onsubmit = run(async () => {
  const number = s.phase === 'idle',
    v = read('value');
  await call(number ? 'phone' : s.phase, number ? v.replace(/[()\s-]/g, '') : v);
  $('value').value = '';
});
$('back').onclick = $('cancelQr').onclick = run(async () => {
  phone = false;
  $('value').value = '';
  await call('resetLogin');
});
$('open').onclick = run(async () => {
  if (!s.mounted) await call('mount');
  if (s.mounted) await call('openDrive');
});
$('disconnect').onclick = run(() => call('unmount'));
$('sync').onclick = run(async () => {
  await call('sync');
  notify('Список обновлён');
});
$('autoMount').onchange = run(() => call('autoMount', $('autoMount').checked));
$('cache').onclick = run(() => call('cache', false));
$('resetCache').onclick = run(() => call('cache', true));
function dialog(title, details, fn, confirm, password = false) {
  dialogAction = fn;
  text('dialogTitle', title);
  text('details', details);
  text('confirm', confirm);
  show('newPassword', password);
  show('repeatRow', !s.locked);
  $('pwd').required = password;
  $('repeat').required = password && !s.locked;
  $('dialog').showModal();
}
$('dismiss').onclick = () => $('dialog').close();
$('dialog').onclose = () => $('modal').reset();
$('modal').onsubmit = run(async () => {
  if ($('repeat').required && read('repeat') !== read('pwd')) {
    $('repeat').setCustomValidity('Пароли не совпадают');
    $('repeat').reportValidity();
    return;
  }
  const password = read('pwd');
  $('dialog').close();
  await dialogAction(password);
});
$('repeat').oninput = $('pwd').oninput = () => $('repeat').setCustomValidity('');
$('labelLegacy').onclick = () =>
  dialog(
    'Добавить подписи в Telegram?',
    'В закрытом канале Lipa Drive у старых документов block.bin появятся имена файлов с диска. Существующие подписи и зашифрованные файлы останутся без изменений.',
    async () => {
      const count = await call('labelLegacy');
      notify(count ? 'Добавлено подписей — ' + count : 'Нет документов без подписи');
    },
    'Добавить',
  );
$('encrypt').onclick = () => {
  const enabled = s.locked || !s.encrypted;
  dialog(
    s.locked ? 'Разблокировать файлы' : enabled ? 'Включить шифрование?' : 'Выключить шифрование?',
    enabled
      ? 'Введите пароль из 8 или более символов. Он понадобится для доступа на другом Mac. Новые файлы будут зашифрованы.'
      : 'Уже загруженные файлы останутся зашифрованными. Новые будут храниться без пароля.',
    (password) => call('encryption', { enabled, password }),
    enabled ? 'Продолжить' : 'Выключить',
    enabled,
  );
};
$('signout').onclick = () =>
  dialog(
    'Выйти из аккаунта?',
    'Диск отключится. Файлы останутся в канале. Если нет связи с Telegram, завершите сеанс также в разделе «Устройства» на телефоне.',
    async () => {
      phone = false;
      await call('logout');
      page('disk');
    },
    'Выйти',
  );
run(async () => {
  await window.__TAURI__.event.listen('drive-state', (event) => render(event.payload));
  await window.__TAURI__.event.listen('drive-error', (event) => error(event.payload));
  await call('state');
})();
