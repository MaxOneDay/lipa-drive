'use strict';

// Pure presentation rules shared by the WebView and the regression tests.
// A Telegram upload finishing and the catalog being committed are separate events.
const DriveStatus = (() => {
  const sizes = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const decimal = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });
  function bytes(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    const unit = Math.min(sizes.length - 1, Math.floor(Math.log2(Math.max(1, n)) / 10));
    return decimal.format(n / 1024 ** unit) + ' ' + sizes[unit];
  }
  const clock = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
  const withDate = new Intl.DateTimeFormat('ru', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  function time(ms, full = false) {
    if (!Number.isFinite(ms) || ms <= 0 || !Number.isFinite(new Date(ms).getTime())) return '';
    return (
      full || new Date(ms).toDateString() !== new Date().toDateString() ? withDate : clock
    ).format(ms);
  }
  const baseName = (name) => name.split('/').pop() || 'Lipa Drive';
  const online = (route) => ['direct', 'proxy', 'mixed'].includes(route);
  const routes = {
    direct: 'Без прокси Lipa',
    proxy: 'Через прокси Lipa',
    mixed: 'Два маршрута',
    'connecting-direct': 'Без прокси Lipa',
    'connecting-proxy': 'Через прокси Lipa',
  };
  function network(s) {
    const connected = online(s.route),
      disconnected = s.route === 'offline';
    const title = connected
      ? 'Telegram на связи'
      : disconnected
        ? 'Нет связи с Telegram'
        : s.route === 'idle' && s.phase === 'idle'
          ? 'Ожидаем входа'
          : 'Подключаемся…';
    const mode =
      routes[s.route] ||
      (s.network.mode === 'proxy'
        ? 'Только прокси'
        : s.network.mode === 'auto' && s.network.host
          ? 'Автоматически'
          : 'Без прокси Lipa');
    return {
      title,
      mode,
      dot: connected ? 'ok' : disconnected ? 'bad' : s.route === 'idle' ? '' : 'busy',
    };
  }
  function summary(s) {
    const rows = s.activity;
    const first = (type) => rows.find((item) => item.type === type);
    const pending = rows.length || s.saving || s.deleting;
    const warn = (title, desc, retry = 'Повторить сейчас') => ({
      title,
      desc,
      retry,
      icon: 'alert',
      tone: 'warn',
    });
    const step = (title, desc, icon = 'clock') => ({ title, desc, icon });
    if (s.queueError)
      return {
        ...warn(
          'Не удалось проверить очередь',
          (time(s.checkedAt)
            ? 'Последний ответ в ' + time(s.checkedAt) + '. '
            : 'Статус передач неизвестен. ') + 'Пока не отключайте диск.',
          'Проверить ещё раз',
        ),
        tone: 'bad',
      };
    if (s.catalogError)
      return warn(
        s.deleting ? 'Удаление ещё не подтверждено' : 'Каталог ещё не сохранён',
        s.catalogError + ' Пока не отключайте диск.',
      );
    if (s.route === 'offline')
      return warn(
        'Нет связи с Telegram',
        pending
          ? 'Оставьте диск подключённым. Lipa продолжит работу после восстановления связи.'
          : 'Проверьте сеть и настройки прокси. Lipa попробует подключиться снова.',
      );
    if (first('retry'))
      return warn(
        'Не удалось отправить файл',
        'Lipa повторит отправку автоматически. Пока не отключайте диск.',
      );
    if (s.busy && !s.mounted)
      return step('Подключаем диск в Finder', 'Загружаем данные о локальных записях.');
    if (!s.mounted && !pending)
      return step('Диск отключён', 'Подключите диск, чтобы файлы появились в Finder.', 'drive');
    if (rows.some((item) => item.stalled))
      return warn(
        'Ждём ответа Telegram',
        'Передача приостановилась. Оставьте диск подключённым и проверьте связь.',
        null,
      );
    if (rows.length > 1)
      return step(
        'Операций в работе — ' + rows.length,
        'Пока идёт передача, оставьте диск подключённым.',
        'files',
      );
    if (first('upload'))
      return step(
        'Отправляем файл в Telegram',
        'Пока идёт передача, оставьте диск подключённым.',
        'up',
      );
    if (first('download'))
      return step(
        'Читаем файл из Telegram',
        'Загружаем данные для Finder. Пока не отключайте диск.',
        'down',
      );
    if (first('waiting'))
      return step(
        'Файл на Mac, ждёт отправки',
        'Передача начнётся автоматически. Оставьте диск подключённым.',
      );
    const removal = first('deleting');
    if (removal && !removal.committed)
      return step(
        removal.shared ? 'Удаляем копию с диска' : 'Сохраняем изменения в каталоге',
        removal.shared
          ? 'Общий документ останется в Telegram. Дождитесь подтверждения каталога.'
          : 'Ждём подтверждения каталога. Пока не отключайте диск.',
      );
    if (removal || s.deleting)
      return {
        ...step(
          'Удаляем из Telegram',
          'Файл уже убран с диска. Ждём подтверждения удаления из канала.',
          'remove',
        ),
        tone: 'warn',
      };
    const saving = first('saving');
    if (saving?.operation === 'write' && saving.total > 0)
      return step(
        'Telegram получил файл',
        'Сохраняем запись о файле в каталоге. Пока не отключайте диск.',
      );
    if (s.saving || saving)
      return step(
        'Сохраняем изменения в каталоге',
        'Ждём подтверждения от Telegram. Пока не отключайте диск.',
      );
    if (s.busy) return step('Выполняем операцию', 'Дождитесь завершения работы с каналом.');
    if (s.problem) return warn('Нужна проверка', s.problem, null);
    if (!s.checkedAt)
      return step('Проверяем очередь', 'Диск подключён. Уточняем состояние передач.');
    if (!online(s.route))
      return step(
        'Подключаемся к Telegram',
        'Диск подключён в Finder. Проверяем связь с Telegram.',
      );
    if (!s.savedAt)
      return step('Диск подключён', 'Здесь будут отображаться новые передачи.', 'drive');
    const latest = s.history[0];
    const last = latest && Date.now() - latest.at < 60000 ? latest : null;
    const title =
      last?.type === 'deleted'
        ? result(last)
        : last?.type === 'shared'
          ? 'Копия удалена с диска'
          : last
            ? 'Все изменения сохранены'
            : 'Диск готов к работе';
    if (!last)
      return step(
        title,
        'Откройте диск в Finder и перетащите туда файлы для отправки в Telegram.',
        'tick',
      );
    const detail =
      last?.type === 'shared'
        ? 'Документ нужен другой копии на диске.'
        : last?.type === 'deleted' && last.previous
          ? 'Прежние версии могут остаться в канале.'
          : 'Последнее изменение в ' + time(last.at) + '.';
    return step(title, detail + ' Диск можно отключить кнопкой внизу.', 'tick');
  }

  function transfer(item, s) {
    const { type, total, done, operation } = item;
    const read = type === 'download',
      writing = type === 'upload',
      saving = type === 'saving';
    const uploaded = saving && operation === 'write' && total > 0;
    const visibleProgress =
      total > 0 && (uploaded || ((writing || read || type === 'retry') && done > 0));
    const quantity = uploaded ? total : Math.min(total, done);
    const percent = visibleProgress ? Math.floor((100 * quantity) / total) : null;
    const metrics = visibleProgress ? bytes(quantity) + ' из ' + bytes(total) : bytes(total);
    const speed =
      item.speed > 0 &&
      !item.stalled &&
      s.route !== 'offline' &&
      (writing || read) &&
      done > 0 &&
      done < total
        ? bytes(item.speed) + '/с'
        : '';
    const attempt = item.attempt > 1 ? 'Попытка ' + item.attempt : '';
    const hint = [];
    let labels = ['На Mac', 'Передача', 'Каталог'],
      stage = 1,
      warning = false;
    if (type === 'deleting') {
      labels = ['На диске удалён', 'Каталог'];
      if (!item.shared && (item.total > 0 || item.folder)) labels.push('Удаление в Telegram');
      stage = item.committed && labels.length > 2 ? 2 : 1;
      hint.push(
        item.shared
          ? 'Общий документ останется в Telegram'
          : item.committed
            ? 'Ждём подтверждения удаления'
            : 'Ждём подтверждения каталога',
      );
    } else if (saving) {
      labels = uploaded
        ? ['На Mac', 'Доставлен', 'Запись в каталог']
        : ['Изменения на Mac', 'Запись в каталог'];
      stage = labels.length - 1;
      hint.push(
        item.folder ? 'Папка' : bytes(total),
        { copy: 'Копирование', move: 'Перемещение', remove: 'Удаление' }[operation] ||
          (uploaded ? 'Файл доставлен' : 'Сохраняем запись'),
      );
    } else if (read) {
      labels = ['Telegram', 'Чтение', 'На Mac'];
      stage = 1;
      hint.push(metrics, speed);
    } else if (type === 'retry') {
      labels[1] = 'Ждёт повтора';
      warning = true;
      hint.push(
        total > 0 ? metrics : '',
        attempt,
        item.error || 'Не удалось отправить файл',
        item.retryAt > Date.now() ? 'Повтор в ' + time(item.retryAt) : '',
      );
    } else if (type === 'waiting') {
      labels[1] = 'В очереди';
      hint.push(bytes(total), attempt, 'Ещё не отправлен');
    } else if (writing) {
      hint.push(
        metrics,
        attempt,
        speed,
        done >= total && total > 0 ? 'Ждём подтверждения' : !done ? 'Подготовка к отправке' : '',
      );
    }
    if (s.queueError && (type === 'waiting' || type === 'retry')) {
      warning = true;
      labels[stage] = 'Нет данных';
      hint.length = 0;
      hint.push(bytes(total), 'Статус очереди неизвестен');
    } else if (
      s.route === 'offline' ||
      item.stalled ||
      (s.catalogError && (saving || type === 'deleting'))
    ) {
      warning = true;
      labels[stage] =
        s.route === 'offline' ? 'Нет связи' : item.stalled ? 'Ждём ответа' : 'Ждёт повтора';
    }
    return { percent, labels, stage, warning, hint: hint.filter(Boolean).join(' · ') };
  }
  const labels = {
    done: 'В Telegram',
    empty: 'В каталоге',
    shared: 'Копия удалена',
    deleted: 'Удалён из Telegram',
    copied: 'Скопирован',
    moved: 'Перемещён',
    replaced: 'Заменён',
  };
  function result(item) {
    if (item.type === 'deleted' && !item.parts && item.total === 0 && !item.folder)
      return 'Удалён из каталога';
    if (item.folder && item.type === 'deleted') return 'Папка удалена';
    if (item.type === 'done' && item.total === 0) return 'В каталоге';
    if (item.type === 'done' && item.canOpen === false) return 'Сохранён';
    return labels[item.type] || 'В каталоге';
  }
  function details(item) {
    const hints = [];
    if (item.type === 'shared')
      hints.push('Документ остался в канале, он нужен другой копии на диске.');
    else if (item.type === 'deleted')
      hints.push(
        item.total === 0 && !item.folder
          ? 'У пустого файла нет вложения в Telegram.'
          : 'Удаление подтверждено. Используемые другими файлами документы сохраняются.',
      );
    else if (item.type === 'empty' || (!item.folder && item.total === 0))
      hints.push('Пустой файл записан в каталог без отдельного сообщения.');
    else if (item.parts > 1)
      hints.push(
        'Откройте собранный файл через Finder.' +
          (item.canOpen ? ' В Telegram откроется сообщение с первой частью.' : ''),
      );
    else if (item.canOpen)
      hints.push('В Telegram откроется связанное сообщение в закрытом канале диска.');
    if (item.encrypted && !['deleted', 'shared'].includes(item.type))
      hints.push('Содержимое зашифровано. Для чтения используйте Finder.');
    if (
      !item.canOpen &&
      item.parts > 0 &&
      !item.folder &&
      !['deleted', 'shared'].includes(item.type)
    )
      hints.push(
        'Это запись о прошлом событии. У файла больше нет подтверждённой ссылки по этому пути.',
      );
    if (item.previous || item.type === 'replaced')
      hints.push('Предыдущие версии этого файла могут остаться в Telegram.');
    return hints.join(' ');
  }
  return { baseName, bytes, time, network, summary, transfer, result, details };
})();
if (typeof module !== 'undefined') module.exports = DriveStatus;
