'use strict';
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { clean, parent, failure } = require('./library');

// These paths belong to Finder and macOS. A successful PUT must survive the
// PROPFIND that rclone uses to verify the write, including after a remount.
function isFinderInfo(name) {
  return /(^|\/)(\.DS_Store|\._[^/]*|\.Spotlight-V100|\.fseventsd|\.Trashes|\.TemporaryItems)(\/|$)/.test(
    name,
  );
}
function missing(e) {
  if (e.code !== 'ENOENT') throw e;
}
async function inspect(file) {
  const stat = await fs.lstat(file).catch(missing);
  if (!stat) return;
  if (!stat.isDirectory() && !stat.isFile()) throw failure(403);
  return { directory: stat.isDirectory(), size: stat.size, time: Math.floor(stat.mtimeMs), file };
}

// Never resolve user-supplied components through a symlink. Only mirror the
// hierarchy inside the account's private metadata directory.
async function directory(lib, name) {
  let dir = lib.file + '.finder';
  for (const part of ['files', ...name.split('/').filter(Boolean)]) {
    if (part === '.' || part === '..') throw failure(400);
    const stat = await inspect(dir);
    if (stat && !stat.directory) throw failure(409);
    dir = path.join(dir, part);
  }
  const stat = await inspect(dir);
  if (stat && !stat.directory) throw failure(409);
  return dir;
}
async function locate(lib, name, writing = false) {
  const dir = parent(name);
  const base = path.posix.basename(name);
  const folder = await directory(lib, dir);
  const localParent = isFinderInfo(dir);
  if (writing) {
    if (localParent ? !(await inspect(folder)) : !lib.items.get(dir)?.directory) throw failure(409);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  }
  // Use the same per-folder key as 0.1.1/0.1.2 for existing .DS_Store data.
  if (base === '.DS_Store' && !localParent)
    return path.join(lib.file + '.finder', createHash('sha256').update(dir).digest('hex'));
  return path.join(folder, base);
}
async function info(lib, name) {
  if (!isFinderInfo(parent(name)) && !lib.items.get(parent(name))?.directory) return;
  return inspect(await locate(lib, name));
}
async function list(lib, name) {
  const folder = await directory(lib, name);
  const entries = (await fs.readdir(folder).catch(missing)) || [];
  const paths = new Set(entries.map((entry) => clean(path.posix.join(name, entry))));
  if (!isFinderInfo(name)) paths.add(path.posix.join(name, '.DS_Store'));
  const rows = [];
  for (const child of paths) {
    if (!isFinderInfo(child)) continue;
    const meta = await info(lib, child);
    if (meta) rows.push([child, meta]);
  }
  return rows;
}
async function put(lib, name, req) {
  const file = await locate(lib, name, true);
  const tmp = path.join(lib.file + '.finder', 'write-' + randomBytes(16).toString('hex'));
  try {
    await pipeline(req, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    const size = req.headers['content-length'];
    if (req.aborted || (size != null && (await fs.stat(tmp)).size !== Number(size)))
      throw failure(400);
    await fs.rename(tmp, file);
  } finally {
    await fs.unlink(tmp).catch(missing);
  }
}
async function mkdir(lib, name) {
  if (path.posix.basename(name) === '.DS_Store') throw failure(405);
  await fs.mkdir(await locate(lib, name, true), { mode: 0o700 });
}
async function remove(meta) {
  if (meta.directory) await fs.rm(meta.file, { recursive: true });
  else await fs.unlink(meta.file);
}
async function relocate(lib, name, meta, target, copy, overwrite) {
  if (name === target || target.startsWith(name + '/') || name.startsWith(target + '/'))
    throw failure(403);
  if (meta.directory && path.posix.basename(target) === '.DS_Store') throw failure(405);
  const dest = await locate(lib, target, true);
  const existing = await inspect(dest);
  // Never merge, replace, or recursively remove an existing metadata tree.
  if (existing && (!overwrite || meta.directory || existing.directory)) throw failure(412);
  if (!copy) await fs.rename(meta.file, dest);
  else if (meta.directory)
    await fs.cp(meta.file, dest, { recursive: true, force: false, errorOnExist: true });
  else {
    const tmp = path.join(lib.file + '.finder', 'copy-' + randomBytes(16).toString('hex'));
    try {
      await fs.copyFile(meta.file, tmp, fs.constants.COPYFILE_EXCL);
      await fs.rename(tmp, dest);
    } finally {
      await fs.unlink(tmp).catch(missing);
    }
  }
  return !!existing;
}
module.exports = { isFinderInfo, info, list, put, mkdir, remove, relocate };
