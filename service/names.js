'use strict';
const path = require('node:path');

// Never expose a Mac path or a folder name. Keep the upload name separate
// from the virtual path so an ordinary rename needs no Telegram re-upload.
function attachment(filePath, index, total) {
  const original = path.posix
    .basename(filePath)
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]/g, '_');
  const base = original || 'file';
  const multi = total !== 1;
  const suffix = multi ? '.part' + String(index + 1).padStart(3, '0') : '';
  const ext = path.posix.extname(base);
  const keep = Buffer.byteLength(ext) <= 48 ? ext : '';
  const stem = base.slice(0, base.length - keep.length);
  let front = '';
  for (const c of stem) {
    if (Buffer.byteLength(front + c + keep + suffix) > 255) break;
    front += c;
  }
  const detail = multi ? ' · часть ' + (index + 1) + (total ? ' из ' + total : '') : '';
  return { name: front + keep + suffix, caption: '📄 ' + base + detail };
}

// An old message may be shared by several copies. Never choose one of
// several different names for it. Encrypted content stays unlabelled.
function legacyLabels(items) {
  const candidates = new Map();
  for (const [path, meta] of items) {
    if (meta.directory) continue;
    for (const [i, block] of meta.blocks.entries()) {
      if (meta.sealed || block.named || candidates.has(block.id)) {
        candidates.set(block.id, null);
        continue;
      }
      const { caption } = attachment(path, i, meta.blocks.length);
      candidates.set(block.id, { id: block.id, size: block.n, caption });
    }
  }
  return [...candidates.values()].filter(Boolean);
}
module.exports = { attachment, legacyLabels };
