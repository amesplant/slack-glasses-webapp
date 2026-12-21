'use strict';
/**
 * The list of dismissed Slack message ids.
 *
 * When a file path is set, the store loads the ids at start and saves them
 * after every change. With no path, the ids live in memory only.
 * The file holds only message ids. It holds no message text and no key.
 *
 * The store keeps at most MAX_IDS ids. When the list is full, the oldest
 * ids drop first.
 */
const fs = require('fs');
const path = require('path');

const MAX_IDS = 2000;

function createDismissedStore(opts = {}) {
  const file = opts.file || '';
  const log = opts.log || (() => {});
  const max = opts.max || MAX_IDS;
  // A Set keeps insertion order, so the first id is always the oldest.
  const ids = new Set();

  // Drops the oldest ids until the list fits the cap.
  function trim() {
    while (ids.size > max) ids.delete(ids.values().next().value);
  }

  // Writes the ids to a temp file next to the target, then renames it.
  // A crash mid-write leaves the old file whole. A failure only logs a short
  // line. The line holds no ids and no error text.
  function save() {
    if (!file) return;
    const tmp = `${file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ ids: [...ids] }));
      fs.renameSync(tmp, file);
    } catch (err) {
      log(`could not save dismissed ids (${err && err.code ? err.code : 'error'})`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
    }
  }

  // Loads the saved ids at start. A missing, empty, or corrupt file
  // leaves the list empty.
  function load() {
    if (!file) return;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (!err || err.code !== 'ENOENT') log('could not read dismissed ids, starting empty');
      return;
    }
    if (!text.trim()) return;
    let saved;
    try {
      saved = JSON.parse(text);
    } catch {
      log('dismissed ids file is corrupt, starting empty');
      return;
    }
    if (!saved || !Array.isArray(saved.ids)) {
      log('dismissed ids file is not valid, starting empty');
      return;
    }
    saved.ids.forEach(id => { if (typeof id === 'string' && id) ids.add(id); });
    trim();
  }

  function has(id) {
    return ids.has(String(id));
  }

  // Adds many ids, then saves once.
  function addMany(list) {
    let changed = false;
    for (const id of list) {
      const key = String(id);
      if (!ids.has(key)) { ids.add(key); changed = true; }
    }
    trim();
    if (changed) save();
  }

  function add(id) {
    addMany([id]);
  }

  function size() {
    return ids.size;
  }

  load();
  return { has, add, addMany, size };
}

module.exports = { createDismissedStore, MAX_IDS };
