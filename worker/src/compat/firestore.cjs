'use strict';
const { getEnv } = require('./context.cjs');

class Timestamp {
  constructor(date) { this._date = new Date(date); }
  toDate() { return new Date(this._date); }
  toMillis() { return this._date.getTime(); }
  static fromDate(date) { return new Timestamp(date); }
  static fromMillis(ms) { return new Timestamp(ms); }
}
class Sentinel {
  constructor(kind, value) { this.kind = kind; this.value = value; }
}
const FieldValue = {
  serverTimestamp: () => new Sentinel('serverTimestamp'),
  increment: n => new Sentinel('increment', Number(n)),
  delete: () => new Sentinel('delete')
};

const { getGoogleAccessToken } = require('./google-auth.cjs');
function projectId() { return getEnv().FIREBASE_PROJECT_ID || 'maianaguasodaexpress'; }
function docName(path) { return `projects/${projectId()}/databases/(default)/documents/${path}`; }
function apiUrl(path) { return `https://firestore.googleapis.com/v1/${path}`; }
async function firestoreFetch(path, init = {}) {
  const token = await getGoogleAccessToken();
  const response = await fetch(apiUrl(path), {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) }
  });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error(body?.error?.message || `Firestore REST ${response.status}`);
    err.code = body?.error?.status || String(response.status);
    throw err;
  }
  return body;
}
function encodeValue(v) {
  if (v instanceof Timestamp) return { timestampValue: v.toDate().toISOString() };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (v instanceof Sentinel) throw new Error('Sentinel no puede codificarse como valor normal.');
  if (v === null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'number') return Number.isInteger(v)
    ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v).fields } };
  return { nullValue: null };
}
function encodeFields(data) {
  const fields = {}, transforms = [], deletes = [];
  for (const [key, value] of Object.entries(data || {})) {
    if (value instanceof Sentinel) {
      if (value.kind === 'serverTimestamp') transforms.push({ fieldPath: key, setToServerValue: 'REQUEST_TIME' });
      else if (value.kind === 'increment') transforms.push({ fieldPath: key, increment: encodeValue(value.value) });
      else if (value.kind === 'delete') deletes.push(key);
    } else {
      fields[key] = encodeValue(value);
    }
  }
  return { fields, transforms, deletes };
}
function decodeValue(v) {
  if (!v) return undefined;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return new Timestamp(v.timestampValue);
  if ('referenceValue' in v) return v.referenceValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return undefined;
}
function decodeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v)]));
}
function fieldPaths(data, prefix = '') {
  const paths = [];
  for (const [k, v] of Object.entries(data || {})) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v instanceof Sentinel) { if (v.kind === 'delete') paths.push(p); }
    else if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Timestamp)) {
      const nested = fieldPaths(v, p);
      paths.push(...(nested.length ? nested : [p]));
    } else paths.push(p);
  }
  return paths;
}
function buildWrite(kind, ref, data, options = {}) {
  if (kind === 'delete') return { delete: docName(ref.path) };
  const encoded = encodeFields(data);
  const write = { update: { name: docName(ref.path), fields: encoded.fields } };
  const mask = options.merge || kind === 'update' ? fieldPaths(data) : [];
  if (mask.length) write.updateMask = { fieldPaths: [...new Set(mask)] };
  if (kind === 'create') write.currentDocument = { exists: false };
  if (kind === 'update') write.currentDocument = { exists: true };
  if (encoded.transforms.length) write.updateTransforms = encoded.transforms;
  return write;
}
class DocumentSnapshot {
  constructor(ref, doc) { this.ref = ref; this.id = ref.id; this._doc = doc || null; this.exists = !!doc; }
  data() { return this._doc ? decodeFields(this._doc.fields || {}) : undefined; }
}
class QuerySnapshot {
  constructor(docs) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
  forEach(fn) { this.docs.forEach(fn); }
}
class Query {
  constructor(collection, filters = [], orders = [], max = null) {
    this.collection = collection; this.filters = filters; this.orders = orders; this.max = max;
  }
  where(field, op, value) { return new Query(this.collection, [...this.filters, { field, op, value }], this.orders, this.max); }
  orderBy(field, direction = 'asc') { return new Query(this.collection, this.filters, [...this.orders, { field, direction }], this.max); }
  limit(n) { return new Query(this.collection, this.filters, this.orders, n); }
  _body(transaction) {
    const structuredQuery = { from: [{ collectionId: this.collection.id }] };
    if (this.filters.length === 1) {
      const f = this.filters[0];
      const ops = { '==':'EQUAL', '!=':'NOT_EQUAL', '<':'LESS_THAN', '<=':'LESS_THAN_OR_EQUAL', '>':'GREATER_THAN', '>=':'GREATER_THAN_OR_EQUAL', 'in':'IN', 'array-contains':'ARRAY_CONTAINS', 'array-contains-any':'ARRAY_CONTAINS_ANY', 'not-in':'NOT_IN' };
      structuredQuery.where = { fieldFilter: { field: { fieldPath: f.field }, op: ops[f.op], value: encodeValue(f.value) } };
    } else if (this.filters.length > 1) {
      structuredQuery.where = { compositeFilter: { op: 'AND', filters: this.filters.map(f => {
        const ops = { '==':'EQUAL', '!=':'NOT_EQUAL', '<':'LESS_THAN', '<=':'LESS_THAN_OR_EQUAL', '>':'GREATER_THAN', '>=':'GREATER_THAN_OR_EQUAL', 'in':'IN', 'array-contains':'ARRAY_CONTAINS', 'array-contains-any':'ARRAY_CONTAINS_ANY', 'not-in':'NOT_IN' };
        return { fieldFilter: { field: { fieldPath: f.field }, op: ops[f.op], value: encodeValue(f.value) } };
      }) } };
    }
    if (this.orders.length) structuredQuery.orderBy = this.orders.map(o => ({ field: { fieldPath: o.field }, direction: o.direction.toUpperCase() === 'DESC' ? 'DESCENDING' : 'ASCENDING' }));
    if (this.max != null) structuredQuery.limit = this.max;
    return transaction ? { structuredQuery, transaction } : { structuredQuery };
  }
  async get(transaction = null) {
    const parentPath = this.collection.path.split('/').slice(0, -1).join('/');
    const parent = parentPath
      ? docName(parentPath)
      : `projects/${projectId()}/databases/(default)/documents`;
    const body = await firestoreFetch(`${parent}:runQuery`, {
      method: 'POST', body: JSON.stringify(this._body(transaction))
    });
    const docs = (body || []).filter(x => x.document).map(x => {
      const path = x.document.name.split('/documents/')[1];
      return new DocumentSnapshot(new DocumentReference(path), x.document);
    });
    return new QuerySnapshot(docs);
  }
}
class DocumentReference {
  constructor(path) { this.path = path; this.id = path.split('/').pop(); }
  collection(id) { return new CollectionReference(`${this.path}/${id}`); }
  async get() {
    try {
      const doc = await firestoreFetch(docName(this.path));
      return new DocumentSnapshot(this, doc);
    } catch (e) {
      if (e.code === 'NOT_FOUND' || e.message.includes('NOT_FOUND')) return new DocumentSnapshot(this, null);
      throw e;
    }
  }
  async set(data, options = {}) { await firestoreFetch(`projects/${projectId()}/databases/(default)/documents:commit`, { method:'POST', body: JSON.stringify({ writes:[buildWrite('set', this, data, options)] }) }); }
  async create(data) { await firestoreFetch(`projects/${projectId()}/databases/(default)/documents:commit`, { method:'POST', body: JSON.stringify({ writes:[buildWrite('create', this, data)] }) }); }
  async update(data) { await firestoreFetch(`projects/${projectId()}/databases/(default)/documents:commit`, { method:'POST', body: JSON.stringify({ writes:[buildWrite('update', this, data)] }) }); }
  async delete() { await firestoreFetch(`projects/${projectId()}/databases/(default)/documents:commit`, { method:'POST', body: JSON.stringify({ writes:[buildWrite('delete', this)] }) }); }
}
class CollectionReference extends Query {
  constructor(path) {
    const parts = path.split('/');
    super({ path, id: parts[parts.length - 1] });
    this.path = path;
    this.id = parts[parts.length - 1];
  }
  doc(id) {
    const newId = id || crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    return new DocumentReference(`${this.path}/${newId}`);
  }
  async add(data) { const ref = this.doc(); await ref.create(data); return ref; }
}
class WriteBatch {
  constructor() { this.writes = []; }
  set(ref, data, options = {}) { this.writes.push(buildWrite('set', ref, data, options)); return this; }
  create(ref, data) { this.writes.push(buildWrite('create', ref, data)); return this; }
  update(ref, data) { this.writes.push(buildWrite('update', ref, data)); return this; }
  delete(ref) { this.writes.push(buildWrite('delete', ref)); return this; }
  async commit() {
    if (this.writes.length > 500) throw new Error('Un batch de Firestore no puede superar 500 escrituras.');
    return firestoreFetch(`projects/${projectId()}/databases/(default)/documents:commit`, { method:'POST', body: JSON.stringify({ writes:this.writes }) });
  }
}
class Transaction {
  constructor(tx) { this.tx = tx; this.writes = []; }
  async get(refOrQuery) {
    if (refOrQuery instanceof Query) return refOrQuery.get(this.tx);
    const token = encodeURIComponent(this.tx);
    try {
      const doc = await firestoreFetch(`${docName(refOrQuery.path)}?transaction=${token}`);
      return new DocumentSnapshot(refOrQuery, doc);
    } catch (e) {
      if (e.code === 'NOT_FOUND' || e.message.includes('NOT_FOUND')) return new DocumentSnapshot(refOrQuery, null);
      throw e;
    }
  }
  set(ref, data, options = {}) { this.writes.push(buildWrite('set', ref, data, options)); return this; }
  create(ref, data) { this.writes.push(buildWrite('create', ref, data)); return this; }
  update(ref, data) { this.writes.push(buildWrite('update', ref, data)); return this; }
  delete(ref) { this.writes.push(buildWrite('delete', ref)); return this; }
}
class Firestore {
  collection(path) { return new CollectionReference(path); }
  batch() { return new WriteBatch(); }
  async runTransaction(callback, options = {}) {
    const max = options.maxAttempts || 5;
    let last;
    for (let attempt = 0; attempt < max; attempt++) {
      const begin = await firestoreFetch(`projects/${projectId()}/databases/(default)/documents:beginTransaction`, { method:'POST', body: JSON.stringify({ options:{ readWrite:{} } }) });
      const tx = new Transaction(begin.transaction);
      try {
        const result = await callback(tx);
        await firestoreFetch(`projects/${projectId()}/databases/(default)/documents:commit`, { method:'POST', body: JSON.stringify({ transaction:begin.transaction, writes:tx.writes }) });
        return result;
      } catch (e) {
        last = e;
        if (!String(e.code || e.message).includes('ABORTED') || attempt === max - 1) throw e;
      }
    }
    throw last;
  }
}
module.exports = { FieldValue, Timestamp, Firestore };
