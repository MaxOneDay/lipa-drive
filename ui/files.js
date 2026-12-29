'use strict';

// Clone local templates only. File names, captions and service messages are
// untrusted strings and are never parsed as markup, URLs or selectors.
const FileLists = (() => {
  const clone = (id) => document.getElementById(id).content.firstElementChild.cloneNode(true);
  function set(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.setAttribute('aria-hidden', 'true');
    svg.append(use);
    return svg;
  }
  function fileIcon(item) {
    if (item.folder) {
      const folder = icon('folder');
      folder.classList.add('folder');
      return folder;
    }
    const node = clone('fileIcon');
    const extension = item.name.match(/\.([a-z0-9]{1,6})$/i)?.[1].toUpperCase() || '';
    const type =
      { JPEG: 'JPG', XLSX: 'XLS', DOCX: 'DOC', PPTX: 'PPT', HEIC: 'IMG' }[extension] ||
      (extension.length > 3 || !extension ? 'FILE' : extension);
    const color =
      {
        PDF: '#b93f40',
        JPG: '#305fb1',
        PNG: '#305fb1',
        IMG: '#305fb1',
        DOC: '#305fb1',
        ZIP: '#956117',
        RAR: '#956117',
        XLS: '#11785c',
        CSV: '#11785c',
        MP4: '#7050a8',
        MOV: '#7050a8',
      }[type] || '#526879';
    node.querySelector('rect').setAttribute('fill', color);
    const label = node.querySelector('text');
    if (type.length > 3) label.setAttribute('font-size', '8');
    label.textContent = type;
    return node;
  }

  // Keep nodes, keyboard focus and accessibility objects across heartbeats.
  // The same path can be active more than once, including concurrent reads.
  function list(target, create) {
    const root = document.getElementById(target);
    const current = new Map();
    return (items, state) => {
      const counts = new Map();
      const live = new Set();
      let cursor = root.firstElementChild;
      for (const item of items) {
        const i = counts.get(item.id) || 0;
        counts.set(item.id, i + 1);
        const key = i + ':' + item.id;
        live.add(key);
        if (!current.has(key)) current.set(key, create(item));
        const row = current.get(key);
        row.update(item, state);
        if (row.node !== cursor) root.insertBefore(row.node, cursor);
        cursor = row.node.nextElementSibling;
      }
      for (const [key, row] of current) {
        if (!live.has(key)) {
          row.node.remove();
          current.delete(key);
        }
      }
      root.hidden = !items.length;
    };
  }
  function identify(row, item) {
    row.prepend(fileIcon(item));
    row.title = item.name;
    const name = row.querySelector('b');
    // Keep the virtual parent folder for duplicate names in different folders.
    name.textContent = item.name.replace(/^\//, '');
    return row.querySelector('small');
  }
  function transfer(entry) {
    const node = clone('transfer');
    const hint = identify(node.querySelector('.file'), entry);
    const meter = node.querySelector('.meter');
    const steps = node.querySelector('.steps');
    const bar = node.querySelector('progress');
    let lastSteps = '';
    return {
      node,
      update(item, state) {
        const view = DriveStatus.transfer(item, state);
        node.classList.toggle('warn', view.warning);
        set(hint, view.hint);
        const measured = view.percent !== null;
        set(meter, measured ? view.percent + '%' : '');
        meter.hidden = bar.hidden = !measured;
        if (measured) {
          if (!bar.hasAttribute('value') || bar.value !== view.percent) bar.value = view.percent;
          const label = (item.type === 'download' ? 'Чтение ' : 'Передача ') + item.name;
          if (bar.getAttribute('aria-label') !== label) bar.setAttribute('aria-label', label);
        }
        const nextSteps = [view.warning, view.stage, ...view.labels].join('|');
        if (lastSteps === nextSteps) return;
        lastSteps = nextSteps;
        const labels = steps.querySelectorAll('span');
        labels.forEach((label, index) => {
          const visible = index < view.labels.length;
          label.hidden = !visible;
          if (index) label.previousElementSibling.hidden = !visible;
          if (!visible) return;
          const done = index < view.stage,
            active = index === view.stage;
          const warn = active && view.warning;
          label.className = done ? 'complete' : warn ? 'waiting' : active ? 'current' : '';
          const status =
            active && item.type === 'upload'
              ? 'up'
              : active && item.type === 'download'
                ? 'down'
                : 'clock';
          label.replaceChildren(icon(done ? 'tick' : warn ? 'alert' : status), view.labels[index]);
          if (active) label.setAttribute('aria-current', 'step');
          else label.removeAttribute('aria-current');
        });
      },
    };
  }
  function events(id, showDetails) {
    return list(id, (entry) => {
      const node = clone('event');
      const meta = identify(node, entry);
      const result = node.querySelector('.result');
      const removed = ['deleted', 'shared'].includes(entry.type);
      const past = !entry.canOpen && entry.type === 'done';
      result.classList.toggle('muted', removed || past);
      result.replaceChildren(icon(removed ? 'remove' : 'tick'), DriveStatus.result(entry));
      set(
        meta,
        [
          entry.folder ? 'Папка' : DriveStatus.bytes(entry.total),
          DriveStatus.time(entry.at),
          entry.previous ? 'Была замена' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      );
      let data = entry;
      node.onclick = () => showDetails(data);
      return {
        node,
        update(item) {
          if (data.canOpen !== item.canOpen && item.type === 'done') {
            result.classList.toggle('muted', !item.canOpen);
            result.replaceChildren(icon('tick'), DriveStatus.result(item));
          }
          data = item;
        },
      };
    });
  }
  function details(item) {
    const box = document.getElementById('fileDetails');
    const rows = [
      ['Результат', DriveStatus.result(item)],
      ['Путь на диске', item.name],
      ['Размер', item.folder ? '' : DriveStatus.bytes(item.total)],
      ['Время', DriveStatus.time(item.at, true)],
      ['Частей', item.parts > 1 ? String(item.parts) : ''],
      ['Вложение', item.original],
      ['Оставшаяся копия', item.sharedPath],
    ];
    box.replaceChildren(
      ...rows
        .filter(([, value]) => value)
        .map(([label, value]) => {
          const row = document.createElement('div');
          row.className = 'row';
          const field = document.createElement('span');
          field.textContent = label;
          const content = document.createElement('strong');
          content.textContent = value;
          row.append(field, content);
          return row;
        }),
    );
  }
  return { transfers: () => list('activity', transfer), events, details };
})();
