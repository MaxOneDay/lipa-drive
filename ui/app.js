'use strict';
const $ = (id) => document.getElementById(id);
const show = (id, yes) => {
  $(id).hidden = !yes;
};
const text = (id, value) => {
  const target = $(id);
  if (target.textContent !== value) target.textContent = value;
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
const { bytes: format, time } = DriveStatus;
const pending = new Set();
const transfers = FileLists.transfers();
const recent = FileLists.events('recent', showFile);
const events = FileLists.events('events', showFile);
let selectedFile;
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
    if (button?.tagName === 'BUTTON') {
      if (pending.has(button)) return;
      pending.add(button);
      button.setAttribute('aria-busy', 'true');
      button.disabled = true;
    }
    try {
      await fn(event);
    } catch (e) {
      error(typeof e === 'string' ? e : e.message);
    } finally {
      if (pending.delete(button)) {
        button.removeAttribute('aria-busy');
        button.disabled = false;
      }
      if (s) {
        if ((button === $('retry') || button === $('sync')) && s.phase === 'ready') showDashboard();
        updateButtons();
      }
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
    if (active) text('title', tab.querySelector('span').textContent);
  }
  $('scroll').scrollTop = 0;
  error('');
  if (s) showIssue();
}
for (const tab of tabs) tab.onclick = () => page(tab.dataset.tab);
$('indicator').onclick = $('setupNetwork').onclick = () => page('connection');
$('diskInfo').onclick = () => page('settings');
$('viewHistory').onclick = () => page('history');
$('diagnostics').onclick = () => {
  page('connection');
  $('serviceDetails').open = true;
};
const mode = () => document.querySelector('[name="mode"]:checked').value;
function describe() {
  const m = mode(),
    mt = read('type') === 'mtproxy';
  text(
    'explain',
    {
      auto: read('host').trim()
        ? 'Сначала используем сеть Mac. Если Telegram не отвечает, пробуем ваш прокси.'
        : 'Сейчас используется сеть Mac. Введите адрес и порт прокси для автоматического переключения.',
      direct: 'Lipa Drive использует сеть Mac. Сохранённый в приложении прокси останется выключен.',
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
          (r.route === 'direct' ? 'Без прокси Lipa' : 'Через прокси Lipa') +
          ' · ' +
          (r.ok ? r.ms + ' мс' : 'нет ответа');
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
    'Сервер и данные входа будут удалены из настроек. Lipa продолжит использовать сеть Mac.',
    () => saveNetwork({ mode: 'auto' }),
    'Забыть',
  );
function showIssue() {
  const onDisk = current === 'disk' && s.phase === 'ready';
  const message = onDisk
    ? s.locked
      ? 'В настройках разблокируйте зашифрованные файлы.'
      : !s.mounted || s.historyError || s.queueError
        ? s.problem
        : ''
    : s.problem || s.queueError;
  text('problem', message || '');
  show('problem', !!message);
}
function updateButtons() {
  const ready = s.phase === 'ready';
  const blocked =
    s.busy ||
    !!s.activity.length ||
    s.saving ||
    !!s.deleting ||
    (s.mounted && (!!s.queueError || !s.checkedAt));
  $('open').disabled = s.busy;
  $('sync').disabled = blocked;
  $('sync').title = blocked
    ? 'Дождитесь завершения операций и проверки очереди'
    : 'Обновить каталог';
  $('retry').disabled = s.busy;
  $('labelLegacy').disabled = !ready || blocked;
  $('disconnect').disabled = blocked;
  $('disconnect').title = blocked
    ? 'Сначала дождитесь завершения операций и проверки очереди'
    : 'Проверить очередь и отключить диск';
  $('getQr').disabled = s.phase !== 'idle';
  $('usePhone').disabled = s.phase !== 'idle';
  $('encrypt').disabled = !ready || blocked;
  $('cache').disabled = s.mounted;
  $('resetCache').disabled = s.mounted;
  $('changeKey').disabled = s.phase !== 'idle';
  $('signout').disabled = blocked;
  for (const button of pending) button.disabled = true;
}
function showConnection() {
  const { title, mode, dot } = DriveStatus.network(s);
  text('route', title);
  text('modeLabel', mode);
  $('dot').className = 'dot ' + dot;
  text('connectionTitle', title);
  $('connectionTitle').parentElement.classList.toggle('bad', dot === 'bad');
  text(
    'routeHint',
    mode + '. Системный VPN может быть включён. Lipa не меняет и не проверяет его настройки.',
  );
  text('diskCheck', s.mounted ? 'Подключён' : 'Отключён');
  text(
    'queueCheck',
    !s.mounted
      ? 'Диск отключён'
      : s.queueError
        ? 'Нет ответа'
        : s.checkedAt
          ? 'Проверено в ' + time(s.checkedAt)
          : 'Проверяем…',
  );
  text('replyCheck', time(s.onlineAt) || 'Нет данных');
  text(
    'proxyCheck',
    s.network.host ? (s.network.type === 'socks5' ? 'SOCKS5' : 'MTProxy') : 'Не задан',
  );
  text(
    'catalogCheck',
    s.catalogError
      ? 'Нет подтверждения'
      : s.saving
        ? 'Сохраняем…'
        : time(s.savedAt) || 'Нет данных',
  );
}
function showDashboard() {
  const view = DriveStatus.summary(s);
  text('summary', view.title);
  text('guidance', view.desc);
  const icon = $('summaryIcon');
  if (icon.getAttribute('href') !== '#i-' + view.icon) icon.setAttribute('href', '#i-' + view.icon);
  $('summary').parentElement.className = 'heading ' + (view.tone || '');
  show('helpActions', view.icon === 'alert');
  show('retry', !!view.retry);
  text('retryText', pending.has($('retry')) ? 'Проверяем…' : view.retry || '');
  text('badge', String(s.activity.length));
  show('badge', !!s.activity.length);
  transfers(s.activity, s);
  const hasHistory = s.history.length > 0;
  const rows = hasHistory ? s.history.slice(0, 3) : s.recentFiles;
  text('recentTitle', hasHistory || !rows.length ? 'Последние события' : 'Файлы на диске');
  const empty = !rows.length && !s.activity.length && !s.saving;
  $('recentTitle').parentElement.hidden = !rows.length && !empty;
  show('noEvents', empty);
  text('emptyTitle', s.mounted ? 'Пока нет передач' : 'Нет недавних событий');
  recent(rows);
  events(s.history);
  show('noHistory', !hasHistory);
  show('clearHistory', hasHistory);
  show('deletionHint', !s.activity.length && !s.saving);
  text('openLabel', s.mounted ? 'Открыть в Finder' : s.busy ? 'Подключаем…' : 'Подключить диск');
  show('disconnect', s.mounted);
  text('diskStatus', s.mounted ? 'Диск подключён' : 'Диск отключён');
  text(
    'diskCounts',
    'Файлов — ' + s.stats.files + ' · Папок — ' + s.stats.dirs + ' · ' + format(s.stats.bytes),
  );
  text(
    'catalogTime',
    pending.has($('sync'))
      ? 'Обновляем каталог…'
      : s.queueError
        ? 'Очередь недоступна'
        : s.catalogError
          ? 'Каталог не сохранён'
          : s.saving
            ? 'Сохраняем каталог…'
            : s.savedAt
              ? 'Каталог проверен в ' + time(s.savedAt)
              : '',
  );
  if ($('fileDialog').open && selectedFile) {
    const currentItem = [...s.history, ...s.recentFiles].find(
      (item) => item.id === selectedFile.id,
    );
    $('openMessage').disabled = !currentItem?.canOpen;
    show('findFile', s.mounted && currentItem?.canReveal);
    if (currentItem && currentItem.canOpen !== selectedFile.canOpen) showFile(currentItem);
  }
}
function render(next) {
  const previous = s;
  s = next;
  if (!networkLoaded) fill(s.network);
  showConnection();
  const ready = s.phase === 'ready',
    waiting = ['resume', 'opening', 'catalog', 'connecting'].includes(s.phase);
  document.querySelector('[data-tab="history"]').hidden = !ready;
  if (!ready && current === 'history') page('disk');
  show('diskBar', ready);
  show('diskDetails', ready);
  show('open', ready);
  showIssue();
  const keys = !s.hasApi || editKey;
  const step = {
    code: 'Код Telegram',
    password: 'Пароль 2FA',
    idle: phone ? 'Номер телефона' : '',
  }[s.phase];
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
  text(
    'waitText',
    s.phase === 'opening'
      ? 'Открываем закрытый канал…'
      : s.phase === 'catalog'
        ? 'Читаем каталог файлов…'
        : s.phase === 'resume' && s.problem
          ? 'Повторим подключение автоматически.'
          : 'Подключаемся к Telegram…',
  );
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
  if (ready) showDashboard();
  else if (previous?.phase === 'ready') {
    transfers([], s);
    recent([]);
    events([]);
    show('badge', false);
    $('fileDialog').close();
  }
  $('autoMount').checked = s.autoMount;
  text('cachePath', s.cache);
  show('resetRow', s.customCache);
  text('encryptLabel', s.locked ? 'Нужен пароль' : s.encrypted ? 'Включено' : 'Выключено');
  text('encrypt', s.locked ? 'Разблокировать…' : s.encrypted ? 'Выключить…' : 'Включить…');
  text('account', s.user || (s.hasApi ? 'Ключи сохранены' : 'Ключи не заданы'));
  show('signout', ready || s.phase === 'resume');
  show('changeKey', !ready && s.phase !== 'resume');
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
function showFile(item) {
  selectedFile = item;
  text('fileTitle', DriveStatus.baseName(item.name));
  FileLists.details(item);
  const hint = DriveStatus.details(item);
  text('fileHint', hint);
  show('fileHint', !!hint);
  $('openMessage').disabled = !item.canOpen;
  show('openMessage', !!item.canOpen);
  show('findFile', s.mounted && item.canReveal);
  if (!$('fileDialog').open) $('fileDialog').showModal();
}
$('closeFile').onclick = () => $('fileDialog').close();
$('fileDialog').onclose = () => {
  selectedFile = null;
  $('fileDetails').replaceChildren();
  text('fileTitle', '');
  text('fileHint', '');
};
$('openMessage').onclick = run(async () => {
  const id = selectedFile.id;
  $('fileDialog').close();
  await call('openMessage', id);
});
$('findFile').onclick = run(async () => {
  const id = selectedFile.id;
  $('fileDialog').close();
  await call('revealFile', id);
});
$('clearHistory').onclick = () =>
  dialog(
    'Очистить историю на этом Mac?',
    'Убрать записи о завершённых операциях? Файлы на диске и сообщения в Telegram сохранятся.',
    async () => {
      await call('clearHistory');
      notify('История очищена');
    },
    'Очистить',
  );
$('retry').onclick = run(async () => {
  const checking = !!s.queueError;
  text('retryText', 'Проверяем…');
  await call('retry');
  if (!s.queueError) notify(checking ? 'Очередь проверена' : 'Повтор запрошен');
});
$('disconnect').onclick = run(() => call('unmount'));
$('sync').onclick = run(async () => {
  text('catalogTime', 'Обновляем каталог…');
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
  await window.__TAURI__.event.listen('drive-error', (event) => {
    // A dead sidecar cannot confirm completion. Do not leave the previous
    // green check or active controls on screen after losing the service.
    if ($('fileDialog').open) $('fileDialog').close();
    if ($('dialog').open) $('dialog').close();
    page('disk');
    for (const id of [
      'home',
      'welcome',
      'waiting',
      'login',
      'keys',
      'setupNetwork',
      'open',
      'diskBar',
      'badge',
      'problem',
    ])
      show(id, false);
    text('route', 'Сервис недоступен');
    text('modeLabel', 'Перезапустите Lipa');
    $('dot').className = 'dot bad';
    error(event.payload);
    s = null;
    document.querySelector('aside').inert = true;
  });
  try {
    await call('state');
  } catch (e) {
    show('waiting', false);
    text('route', 'Не удалось подключиться');
    $('dot').className = 'dot bad';
    throw e;
  }
})();
