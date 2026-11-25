const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, webcrypto } = require('node:crypto');
if (!global.crypto) global.crypto = webcrypto;
const backend = require('../src/backend/index.cjs');
const context = require('../src/compat/context.cjs');
const { Firestore, FieldValue } = require('../src/compat/firestore.cjs');

test('el backend conserva todas las operaciones callable esperadas', () => {
  const expected = [
    'createCompanyWithAdmin','createTenantUser','migrateLegacyOperationalRecords',
    'recordCompanyPayment','listCompanyPayments','postCompanyAnnouncement',
    'migrateLegacyStockControl','recordOperationalSale','cancelOperationalSale',
    'adjustCentralInventory','createInventoryProduct','recordProduction',
    'setBranchOpeningStock','createBranchTransfer','receiveBranchTransfer',
    'recordDispatchEvent','setCompanyStatus','updateCompanyBilling','deleteTenantUser',
    'suspendOverdueCompanies'
  ];
  for (const name of expected) assert.equal(typeof backend[name], 'function', `${name} debe exportarse`);
});

test('el adaptador REST lee documentos, conserva Timestamp y escribe transforms', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type:'pkcs8', format:'pem' });
  const env = {
    FIREBASE_PROJECT_ID:'maianaguasodaexpress',
    FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'worker-test@maianaguasodaexpress.iam.gserviceaccount.com', private_key:pem})
  };
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, init={}) => {
    const u = String(url); calls.push({url:u, init});
    if (u === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({access_token:'fake-access-token', expires_in:3600}), {status:200});
    }
    if (u.includes('/documents/companies/demo-company')) {
      return new Response(JSON.stringify({
        name:'projects/maianaguasodaexpress/databases/(default)/documents/companies/demo-company',
        fields:{status:{stringValue:'active'}, createdAt:{timestampValue:'2026-11-24T12:00:00.000Z'}}
      }), {status:200});
    }
    if (u.endsWith('/documents:commit')) {
      return new Response(JSON.stringify({writeResults:[{}]}), {status:200});
    }
    return new Response(JSON.stringify({error:{status:'NOT_FOUND',message:'not found'}}), {status:404});
  };
  try {
    await context.withEnv(env, async () => {
      const db = new Firestore();
      const ref = db.collection('companies').doc('demo-company');
      const snap = await ref.get();
      assert.equal(snap.exists, true);
      assert.equal(snap.data().status, 'active');
      assert.equal(snap.data().createdAt.toDate().toISOString(), '2026-11-24T12:00:00.000Z');
      await ref.set({ status:'suspended', updatedAt:FieldValue.serverTimestamp() }, {merge:true});
    });
    const commit = calls.find(c => String(c.url).endsWith('/documents:commit'));
    assert.ok(commit, 'debe ejecutar commit REST');
    const payload = JSON.parse(commit.init.body);
    assert.equal(payload.writes[0].update.fields.status.stringValue, 'suspended');
    assert.equal(payload.writes[0].updateTransforms[0].setToServerValue, 'REQUEST_TIME');
    assert.ok(!payload.writes[0].updateMask?.fieldPaths?.includes('updatedAt'), 'serverTimestamp no debe solaparse con updateMask');
  } finally {
    global.fetch = originalFetch;
  }
});

test('las consultas de colección raíz usan el parent REST correcto', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type:'pkcs8', format:'pem' });
  const env = { FIREBASE_PROJECT_ID:'maianaguasodaexpress', FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'worker-test@maianaguasodaexpress.iam.gserviceaccount.com',private_key:pem}) };
  const originalFetch = global.fetch;
  const urls=[];
  global.fetch=async (url) => {
    const u=String(url); urls.push(u);
    if (u==='https://oauth2.googleapis.com/token') return new Response(JSON.stringify({access_token:'fake',expires_in:3600}),{status:200});
    if (u.endsWith('/documents:runQuery')) return new Response('[]',{status:200});
    return new Response(JSON.stringify({error:{status:'NOT_FOUND'}}),{status:404});
  };
  try {
    await context.withEnv(env, async()=> { await new Firestore().collection('companies').where('status','==','active').get(); });
    assert.ok(urls.some(u=>u==='https://firestore.googleapis.com/v1/projects/maianaguasodaexpress/databases/(default)/documents:runQuery'));
  } finally { global.fetch=originalFetch; }
});

test('el adaptador ejecuta una transacción Firestore con lectura y commit', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type:'pkcs8', format:'pem' });
  const env = { FIREBASE_PROJECT_ID:'maianaguasodaexpress', FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'worker-test@maianaguasodaexpress.iam.gserviceaccount.com',private_key:pem}) };
  const originalFetch=global.fetch; const calls=[];
  global.fetch=async (url,init={})=>{
    const u=String(url); calls.push({url:u,init});
    if(u==='https://oauth2.googleapis.com/token') return new Response(JSON.stringify({access_token:'fake-tx',expires_in:3600}),{status:200});
    if(u.endsWith(':beginTransaction')) return new Response(JSON.stringify({transaction:'dHgtMQ=='}),{status:200});
    if(u.includes('/documents/companies/demo-company?transaction=')) return new Response(JSON.stringify({name:'projects/maianaguasodaexpress/databases/(default)/documents/companies/demo-company',fields:{status:{stringValue:'active'}}}),{status:200});
    if(u.endsWith(':commit')) return new Response(JSON.stringify({writeResults:[{}]}),{status:200});
    return new Response(JSON.stringify({error:{status:'NOT_FOUND'}}),{status:404});
  };
  try {
    await context.withEnv(env,async()=>{
      const db=new Firestore(); const ref=db.collection('companies').doc('demo-company');
      const result=await db.runTransaction(async tx=>{const snap=await tx.get(ref); assert.equal(snap.data().status,'active'); tx.update(ref,{status:'active'}); return 'committed';});
      assert.equal(result,'committed');
    });
    const commit=calls.find(c=>String(c.url).endsWith(':commit'));
    assert.equal(JSON.parse(commit.init.body).transaction,'dHgtMQ==');
    assert.equal(JSON.parse(commit.init.body).writes[0].update.fields.status.stringValue,'active');
  } finally { global.fetch=originalFetch; }
});

test('Firebase Auth REST crea usuarios y aplica custom claims mediante OAuth', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type:'pkcs8', format:'pem' });
  const env = { FIREBASE_PROJECT_ID:'maianaguasodaexpress', FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify({client_email:'worker-test@maianaguasodaexpress.iam.gserviceaccount.com',private_key:pem}) };
  const originalFetch=global.fetch; const calls=[];
  global.fetch=async (url,init={})=>{
    const u=String(url); calls.push({url:u,init});
    if(u==='https://oauth2.googleapis.com/token') return new Response(JSON.stringify({access_token:'fake-auth',expires_in:3600}),{status:200});
    if(u.endsWith('/projects/maianaguasodaexpress/accounts')) return new Response(JSON.stringify({localId:'uid-created',email:'admin@example.test'}),{status:200});
    if(u.endsWith('/projects/maianaguasodaexpress/accounts:update')) return new Response(JSON.stringify({localId:'uid-created'}),{status:200});
    return new Response(JSON.stringify({error:{message:'unexpected'}}),{status:400});
  };
  try {
    await context.withEnv(env,async()=>{
      const admin=require('../src/compat/firebase-admin.cjs');
      const user=await admin.auth().createUser({email:'admin@example.test',password:'Password-123!',displayName:'Admin'});
      assert.equal(user.uid,'uid-created');
      await admin.auth().setCustomUserClaims(user.uid,{superAdmin:true});
    });
    assert.ok(calls.some(c=>String(c.url).endsWith('/projects/maianaguasodaexpress/accounts')));
    const claimCall=calls.find(c=>String(c.url).endsWith('/projects/maianaguasodaexpress/accounts:update'));
    assert.deepEqual(JSON.parse(claimCall.init.body),{localId:'uid-created',customAttributes:JSON.stringify({superAdmin:true})});
  } finally { global.fetch=originalFetch; }
});
