'use strict';

/* A tiny in-memory stand-in for the parts of the Firestore Admin SDK that
   functions/mpg-members.js uses. Tests only: no network, no real project. */

const DELETE = Symbol('deleteField');
const deleteField = () => DELETE;

const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v);

function applyMerge(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === DELETE) delete target[k];
    else if (isPlain(v)) target[k] = applyMerge(isPlain(target[k]) ? target[k] : {}, v);
    else target[k] = clone(v);
  }
  return target;
}

function stripDeletes(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === DELETE) continue;
    out[k] = isPlain(v) ? stripDeletes(v) : clone(v);
  }
  return out;
}

class FakeFirestore {
  constructor(seed = {}) {
    this.docs = new Map();
    for (const [path, data] of Object.entries(seed)) this.docs.set(path, clone(data));
  }

  snapshot(path) {
    const data = this.docs.get(path);
    const id = path.split('/').pop();
    return { id, exists: data !== undefined, data: () => clone(data), ref: this.doc(path) };
  }

  doc(path) {
    const db = this;
    return {
      id: path.split('/').pop(),
      path,
      get: async () => db.snapshot(path),
      set: async (data, opts) => db.write(path, 'set', data, opts),
      update: async data => db.write(path, 'update', data),
      delete: async () => db.write(path, 'delete')
    };
  }

  collection(name) {
    const db = this;
    return {
      doc: id => db.doc(name + '/' + id),
      get: async () => ({
        docs: [...db.docs.keys()]
          .filter(p => p.startsWith(name + '/') && p.split('/').length === 2)
          .sort()
          .map(p => db.snapshot(p))
      })
    };
  }

  write(path, kind, data, opts) {
    if (kind === 'delete') { this.docs.delete(path); return; }
    if (kind === 'set') {
      if (opts && opts.merge) this.docs.set(path, applyMerge(clone(this.docs.get(path)) || {}, data));
      else this.docs.set(path, stripDeletes(data));
      return;
    }
    // update: the document must exist; dotted keys are field paths.
    const cur = this.docs.get(path);
    if (cur === undefined) throw new Error('NOT_FOUND: no document to update: ' + path);
    const next = clone(cur);
    for (const [key, value] of Object.entries(data)) {
      const parts = key.split('.');
      let obj = next;
      for (const part of parts.slice(0, -1)) obj = isPlain(obj[part]) ? obj[part] : (obj[part] = {});
      const last = parts[parts.length - 1];
      if (value === DELETE) delete obj[last];
      else obj[last] = clone(value);
    }
    this.docs.set(path, next);
  }

  batch() {
    const ops = [];
    return {
      set: (ref, data, opts) => ops.push([ref.path, 'set', data, opts]),
      update: (ref, data) => ops.push([ref.path, 'update', data]),
      delete: ref => ops.push([ref.path, 'delete']),
      commit: async () => { for (const op of ops) this.write(...op); }
    };
  }

  async runTransaction(fn) {
    const ops = [];
    const tx = {
      get: async ref => this.snapshot(ref.path),
      set: (ref, data, opts) => ops.push([ref.path, 'set', data, opts]),
      update: (ref, data) => ops.push([ref.path, 'update', data]),
      delete: ref => ops.push([ref.path, 'delete'])
    };
    const result = await fn(tx);
    for (const op of ops) this.write(...op);
    return result;
  }

  data(path) { return clone(this.docs.get(path)); }
}

module.exports = { FakeFirestore, deleteField };
