import context from './compat/context.cjs';
const { withEnv } = context;
import backend from './backend/index.cjs';
import { jwtVerify, createRemoteJWKSet } from 'jose';

const PROJECT = 'maianaguasodaexpress';
const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));
const ALLOWED_FUNCTIONS = new Set([
  'createCompanyWithAdmin','createTenantUser',
  'recordCompanyPayment','listCompanyPayments','postCompanyAnnouncement',
  'recordOperationalSale','cancelOperationalSale',
  'adjustCentralInventory','createInventoryProduct','recordProduction',
  'setBranchOpeningStock','createBranchTransfer','receiveBranchTransfer',
  'recordDispatchEvent','setCompanyStatus','updateCompanyBilling','deleteTenantUser'
]);
function cors(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = env.ALLOWED_ORIGIN || '*';
  return {
    'access-control-allow-origin': allowed === '*' ? '*' : (origin === allowed ? origin : allowed),
    'access-control-allow-methods':'POST, GET, OPTIONS',
    'access-control-allow-headers':'Authorization, Content-Type',
    'access-control-max-age':'86400',
    'vary':'Origin'
  };
}
function json(data, status, headers={}) {
  return new Response(JSON.stringify(data), {status, headers:{'content-type':'application/json; charset=utf-8', ...headers}});
}
async function verifyUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) throw Object.assign(new Error('Debes iniciar sesión.'), {status:401, code:'unauthenticated'});
  const verified = await jwtVerify(token, JWKS, {issuer:`https://securetoken.google.com/${PROJECT}`, audience:PROJECT, algorithms:['RS256']});
  const p = verified.payload;
  if (!Number.isFinite(p.auth_time) || p.auth_time > Math.floor(Date.now()/1000) + 60) throw Object.assign(new Error('Token Firebase no válido.'), {status:401, code:'unauthenticated'});
  if (!p.sub) throw Object.assign(new Error('Token sin UID.'), {status:401, code:'unauthenticated'});
  return {uid:p.sub, token:p, ...p};
}
export default {
  async fetch(request, env, ctx) {
    const headers = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, {status:204, headers});
    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') {
      return json({ok:true, service:'agua-soda-api', project:PROJECT, billingProvider:'none'}, 200, headers);
    }
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : json({error:'Not found'},404,headers);
    }
    if (request.method !== 'POST') return json({error:{status:'METHOD_NOT_ALLOWED',message:'Usa POST.'}},405,headers);
    const name = url.pathname.slice('/api/'.length).replace(/\/+$/,'');
    if (!ALLOWED_FUNCTIONS.has(name) || typeof backend[name] !== 'function') {
      return json({error:{status:'NOT_FOUND',message:'Operación no disponible.'}},404,headers);
    }
    try {
      const user = await verifyUser(request, env);
      const body = await request.json().catch(() => ({}));
      const data = body.data && typeof body.data === 'object' ? body.data : {};
      const result = await withEnv(env, () => backend[name]({auth:user, data}));
      return json({result},200,headers);
    } catch (error) {
      const code = error.code || (error.status === 401 ? 'unauthenticated' : 'internal');
      const status = error.status || ({
        'unauthenticated':401,'permission-denied':403,'not-found':404,
        'invalid-argument':400,'failed-precondition':409,'already-exists':409
      }[code] || 500);
      if (status >= 500) console.error('API error', name, error.message, error.stack);
      return json({error:{status:String(code).toUpperCase().replace(/-/g,'_'),message:status>=500?'No se pudo completar la operación. Revisa los registros del Worker.':error.message}},status,headers);
    }
  },
  async scheduled(controller, env, ctx) {
    if (typeof backend.suspendOverdueCompanies !== 'function') return;
    await withEnv(env, () => backend.suspendOverdueCompanies());
  }
};
