'use strict';
const { getEnv } = require('./context.cjs');
function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/g,'');
}
function pemToArrayBuffer(pem) {
  const body = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,'');
  const raw = atob(body);
  return Uint8Array.from(raw, c => c.charCodeAt(0)).buffer;
}
let cached = null;
async function getGoogleAccessToken() {
  const env = getEnv();
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}');
  if (!sa.client_email || !sa.private_key) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON no contiene una cuenta de servicio válida.');
  const now = Math.floor(Date.now()/1000);
  const head = b64url(new TextEncoder().encode(JSON.stringify({alg:'RS256',typ:'JWT'})));
  const claim = b64url(new TextEncoder().encode(JSON.stringify({
    iss:sa.client_email,
    scope:'https://www.googleapis.com/auth/cloud-platform',
    aud:'https://oauth2.googleapis.com/token',
    iat:now, exp:now+3500
  })));
  const unsigned = `${head}.${claim}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(sa.private_key), {name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'}, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const assertion = `${unsigned}.${b64url(new Uint8Array(sig))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method:'POST', headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion})
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error_description || body.error || 'No se pudo autenticar la cuenta de servicio.');
  cached = {token:body.access_token, exp:Date.now()+Number(body.expires_in||3600)*1000};
  return cached.token;
}
module.exports = { getGoogleAccessToken };
