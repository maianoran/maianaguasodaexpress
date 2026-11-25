'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const storage = new AsyncLocalStorage();
function withEnv(env, fn) { return storage.run(env, fn); }
function getEnv() {
  const env = storage.getStore();
  if (!env) throw new Error('No hay contexto de ejecución Cloudflare.');
  return env;
}
module.exports = { withEnv, getEnv };
