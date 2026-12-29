'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const view = require('../ui/status');

const now = Date.now();
const state = {
  phase: 'ready',
  mounted: true,
  route: 'direct',
  network: { mode: 'auto' },
  checkedAt: now,
  savedAt: now,
  activity: [],
  history: [],
};
const file = { id: 'write', name: '/Папка/отчёт.pdf', total: 1024 * 1024, done: 0 };
const describe = (change) => view.summary({ ...state, ...change });

test('Only a checked idle drive with a saved catalog can offer safe ejection', () => {
  for (const change of [
    { queueError: 'Нет связи' },
    { checkedAt: 0 },
    { mounted: false },
    { busy: true },
    { route: 'offline' },
    { route: 'connecting-proxy' },
    { catalogError: 'Нет подтверждения' },
    { savedAt: 0 },
    { saving: true },
    { deleting: 1 },
    ...['upload', 'download', 'waiting', 'saving', 'deleting', 'retry'].map((type) => ({
      activity: [{ ...file, type }],
    })),
  ]) {
    assert.doesNotMatch(describe(change).desc, /можно отключить/);
  }
  assert.match(describe({ history: [{ ...file, type: 'done', at: now }] }).desc, /можно отключить/);
  assert.match(describe({ queueError: 'Нет связи' }).retry, /Проверить/);
  assert.match(describe({ catalogError: 'Нет подтверждения' }).title, /Каталог/);
  assert.match(describe({ route: 'offline' }).title, /Нет связи/);
});

test('Progress is measured per attempt and 100 percent still waits for the catalog', () => {
  const transfer = (change, overrides = {}) =>
    view.transfer({ ...file, type: 'upload', ...change }, { ...state, ...overrides });
  assert.equal(transfer({ type: 'waiting' }).percent, null);
  assert.equal(transfer({}).percent, null);
  const partial = { done: file.total / 2, speed: 2048 };
  assert.equal(transfer(partial).percent, 50);
  assert.match(transfer(partial).hint, /2 КБ\/с/);
  assert.doesNotMatch(transfer(partial, { route: 'offline' }).hint, /\/с/);
  assert.doesNotMatch(transfer({ ...partial, stalled: true }).hint, /\/с/);
  assert.equal(transfer({ done: file.total - 1 }).percent, 99);
  assert.match(transfer({ done: file.total }).hint, /подтверждения/);
  const saving = { ...file, type: 'saving', operation: 'write' };
  assert.equal(transfer(saving).percent, 100);
  assert.match(describe({ activity: [saving], saving: true }).desc, /каталог/);
  assert.equal(transfer({ ...saving, total: 0 }).percent, null);
  assert.equal(transfer({ ...saving, operation: 'copy' }).percent, null);
  assert.match(transfer({ type: 'retry', attempt: 2, error: 'Прервано' }).hint, /Прервано/);
  assert.match(transfer({ type: 'waiting' }, { queueError: 'Сбой' }).hint, /неизвестен/);
});

test('A shared copy, physical deletion, overwrite and metadata-only file are distinct', () => {
  const deleting = { ...file, type: 'deleting', shared: true, committed: false };
  assert.match(describe({ activity: [deleting] }).desc, /останется/);
  assert.doesNotMatch(view.transfer(deleting, state).labels.join(' '), /Удаление в Telegram/);
  assert.match(
    describe({ activity: [{ ...deleting, shared: false, committed: true }] }).title,
    /Удаляем из Telegram/,
  );
  assert.match(view.details({ ...file, type: 'shared' }), /другой копии/);
  assert.match(view.details({ ...file, type: 'deleted', previous: true }), /Предыдущие версии/);
  assert.match(view.details({ ...file, type: 'empty', total: 0 }), /без отдельного сообщения/);
  assert.match(view.details({ ...file, type: 'done', parts: 2, canOpen: true }), /первой частью/);
  assert.doesNotMatch(view.result({ ...file, type: 'done', canOpen: false }), /В Telegram/);
});

test('A direct Telegram socket says nothing about the system VPN', () => {
  assert.equal(view.network(state).mode, 'Без прокси Lipa');
  assert.equal(view.network({ ...state, route: 'proxy' }).mode, 'Через прокси Lipa');
  assert.match(view.network({ ...state, route: 'offline' }).title, /Нет связи/);
  assert.doesNotMatch(view.network({ ...state, route: 'offline' }).mode, /Автоматически/);
});
