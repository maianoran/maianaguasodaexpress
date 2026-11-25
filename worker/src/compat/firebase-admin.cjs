'use strict';
const { getEnv } = require('./context.cjs');
const { Firestore, FieldValue, Timestamp } = require('./firestore.cjs');
const db = new Firestore();

async function adminAuthRequest(path, payload) {
  const env = getEnv();
  const { getGoogleAccessToken } = require('./google-auth.cjs');
  const token = await getGoogleAccessToken();
  const project = env.FIREBASE_PROJECT_ID || 'maianaguasodaexpress';
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${project}/${path}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type':'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body?.error?.message || `Firebase Auth REST ${response.status}`);
    err.code = body?.error?.message || String(response.status);
    throw err;
  }
  return body;
}
const auth = {
  async createUser(data) {
    const body = await adminAuthRequest('accounts', {
      email: data.email,
      password: data.password,
      displayName: data.displayName || '',
      disabled: data.disabled === true,
      emailVerified: data.emailVerified === true
    });
    return { uid: body.localId, email: body.email || data.email, displayName: body.displayName || data.displayName || '' };
  },
  async setCustomUserClaims(uid, claims) {
    await adminAuthRequest('accounts:update', { localId: uid, customAttributes: JSON.stringify(claims || {}) });
  },
  async deleteUser(uid) { await adminAuthRequest('accounts:delete', { localId: uid }); },
  async updateUser(uid, patch) { await adminAuthRequest('accounts:update', { localId: uid, ...patch }); }
};
function admin() {}
admin.initializeApp = () => {};
admin.firestore = () => db;
admin.firestore.FieldValue = FieldValue;
admin.firestore.Timestamp = Timestamp;
admin.auth = () => auth;
module.exports = admin;
