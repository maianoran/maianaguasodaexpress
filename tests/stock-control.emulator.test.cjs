'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const admin = require('firebase-admin');

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-agua-soda-express';
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST || '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST;

if (!FIRESTORE_HOST) {
  throw new Error('FIRESTORE_EMULATOR_HOST no está definido. Ejecuta esta prueba mediante firebase emulators:exec.');
}
if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error('FIREBASE_AUTH_EMULATOR_HOST no está definido. Inicia también el emulador de Authentication.');
}

admin.initializeApp({ projectId: PROJECT_ID });
const db = admin.firestore();
const auth = admin.auth();

const PRODUCT_KEYS = ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'];

function inventory(initial = 10) {
  return [
    { id: 'bidon20L', nombre: 'Bidón de agua 20 L', cantidad: initial, unidad: 'unidades' },
    { id: 'bidon12L', nombre: 'Bidón de agua 12 L', cantidad: initial, unidad: 'unidades' },
    { id: 'soda15L', nombre: 'Sifón de soda 1,5 L', cantidad: initial, unidad: 'unidades' },
    { id: 'soda500cc', nombre: 'Sifón de soda 500 cc', cantidad: initial, unidad: 'unidades' }
  ];
}

function quantities(overrides = {}) {
  return Object.fromEntries(PRODUCT_KEYS.map(key => [key, Number(overrides[key] || 0)]));
}

async function getIdToken(email, password) {
  const response = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    }
  );
  const body = await response.json();
  if (!response.ok || !body.idToken) {
    throw new Error(`No se pudo obtener ID token del emulador Auth: ${JSON.stringify(body)}`);
  }
  return body.idToken;
}

async function createActor(companyId, role = 'admin', profileExtra = {}, authUids = []) {
  const uid = `audit_${role}_${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}`;
  const email = `${uid}@example.test`;
  const password = 'Test-only-Password-123!';
  const user = await auth.createUser({ uid, email, password });
  authUids.push(uid);
  await auth.setCustomUserClaims(uid, { companyId, role });
  await db.collection('companies').doc(companyId).collection('users').doc(uid).set({
    nombre: 'Usuario de prueba',
    apellido: 'Emulador',
    role,
    permisosInternos: role === 'interno' ? ['sucursales'] : [],
    ...profileExtra
  });
  return { uid: user.uid, token: await getIdToken(email, password), role };
}

async function createFixture() {
  const companyId = `audit_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const companyRef = db.collection('companies').doc(companyId);
  await companyRef.set({
    nombre: 'Empresa de pruebas aislada',
    status: 'active',
    subscriptionStatus: 'active',
    accessUntil: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000))
  });

  await companyRef.collection('migrationControl').doc('stockControlV1').set({ status: 'complete' });
  await companyRef.collection('stockControl').doc('current').set({
    inventory: inventory(10),
    centralReturns: { vacios: {}, movimientos: [] },
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const branches = [
    { id: 'branch-a', nombre: 'Sucursal A', localidad: 'Localidad A', encargadoId: '' },
    { id: 'branch-b', nombre: 'Sucursal B', localidad: 'Localidad B', encargadoId: '' }
  ];
  await companyRef.collection('appData').doc('branches').set({
    kind: 'array',
    count: 1,
    updatedBy: 'emulator-test'
  });
  await companyRef.collection('appData').doc('branches').collection('chunks').doc('chunk_0000').set({
    index: 0,
    items: branches
  });

  for (const branchId of ['branch-a', 'branch-b']) {
    await companyRef.collection('branchStocks').doc(branchId).set({
      branchId,
      llenos: {},
      vacios: quantities(),
      movimientos: []
    });
  }

  const authUids = [];
  const adminActor = await createActor(companyId, 'admin', {}, authUids);
  return { companyId, companyRef, adminActor, branches, authUids };
}

async function cleanupFixture(fixture) {
  if (!fixture) return;
  try {
    await Promise.all((fixture.authUids || []).map(uid => auth.deleteUser(uid).catch(() => {})));
  } catch (_) {
    // La limpieza de Auth no debe ocultar el resultado de la prueba.
  }
  await db.recursiveDelete(fixture.companyRef).catch(() => {});
}

async function callFunction(name, idToken, data) {
  const response = await fetch(`http://${FUNCTIONS_HOST}/${PROJECT_ID}/us-central1/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({ data })
  });
  const body = await response.json().catch(() => ({}));
  if (body.error) {
    const error = new Error(body.error.message || `Falló ${name}`);
    error.status = body.error.status;
    error.httpStatus = response.status;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}: ${JSON.stringify(body)}`);
    error.httpStatus = response.status;
    throw error;
  }
  return body.result;
}

function transferPayload(id, branchId = 'branch-a', values = { bidon20L: 2 }) {
  return {
    id,
    branchId,
    quantities: quantities(values),
    observaciones: 'Prueba automatizada en emulador'
  };
}

async function readCentralInventory(companyRef, key = 'bidon20L') {
  const snapshot = await companyRef.collection('stockControl').doc('current').get();
  const item = (snapshot.data().inventory || []).find(product => product.id === key);
  return Number(item?.cantidad || 0);
}

async function readBranchStock(companyRef, branchId = 'branch-a') {
  const snapshot = await companyRef.collection('branchStocks').doc(branchId).get();
  return snapshot.data();
}

async function readTransfer(companyRef, id) {
  const snapshot = await companyRef.collection('branchTransfers').where('id', '==', id).limit(2).get();
  assert.equal(snapshot.size, 1, `Debe existir exactamente una transferencia ${id}`);
  return snapshot.docs[0].data();
}

async function movementsForTransfer(companyRef, id) {
  const snapshot = await companyRef.collection('stockMovements').where('referencia', '==', id).get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function withFixture(fn) {
  const fixture = await createFixture();
  try {
    await fn(fixture);
  } finally {
    await cleanupFixture(fixture);
  }
}

test('transferencia concurrente con el mismo ID descuenta stock una sola vez', async () => {
  await withFixture(async ({ companyRef, adminActor }) => {
    const payload = transferPayload('concurrente-001', 'branch-a', { bidon20L: 2 });
    const results = await Promise.all([
      callFunction('createBranchTransfer', adminActor.token, payload),
      callFunction('createBranchTransfer', adminActor.token, payload)
    ]);

    assert.equal(results.filter(result => result.duplicate === false).length, 1);
    assert.equal(results.filter(result => result.duplicate === true).length, 1);
    assert.equal(await readCentralInventory(companyRef), 8);
    assert.equal((await movementsForTransfer(companyRef, payload.id)).filter(item => item.tipo === 'salida_sucursal').length, 1);
  });
});

test('reutilizar un ID de transferencia con cantidades distintas se rechaza', async () => {
  await withFixture(async ({ companyRef, adminActor }) => {
    const payload = transferPayload('payload-distinto-001', 'branch-a', { bidon20L: 2 });
    await callFunction('createBranchTransfer', adminActor.token, payload);

    await assert.rejects(
      callFunction('createBranchTransfer', adminActor.token, {
        ...payload,
        quantities: quantities({ bidon20L: 3 })
      }),
      error => error.status === 'ALREADY_EXISTS'
    );
    assert.equal(await readCentralInventory(companyRef), 8);
  });
});

test('una sucursal inexistente se rechaza sin descontar inventario', async () => {
  await withFixture(async ({ companyRef, adminActor }) => {
    await assert.rejects(
      callFunction('createBranchTransfer', adminActor.token, transferPayload('sucursal-inexistente-001', 'branch-no-existe', { bidon20L: 2 })),
      error => error.status === 'NOT_FOUND'
    );
    assert.equal(await readCentralInventory(companyRef), 10);
    assert.equal((await companyRef.collection('branchTransfers').get()).size, 0);
  });
});

test('recepción parcial exige observación, registra faltante sin nuevo descuento y es idempotente', async () => {
  await withFixture(async ({ companyRef, adminActor }) => {
    const payload = transferPayload('recepcion-parcial-001', 'branch-a', { bidon20L: 4 });
    await callFunction('createBranchTransfer', adminActor.token, payload);
    assert.equal(await readCentralInventory(companyRef), 6);

    const partialReceipt = {
      transferId: payload.id,
      received: quantities({ bidon20L: 2 }),
      empty: quantities(),
      observaciones: ''
    };
    await assert.rejects(
      callFunction('receiveBranchTransfer', adminActor.token, partialReceipt),
      error => error.status === 'FAILED_PRECONDITION'
    );
    assert.equal((await readTransfer(companyRef, payload.id)).estado, 'en_transito');

    const result = await callFunction('receiveBranchTransfer', adminActor.token, {
      ...partialReceipt,
      observaciones: 'Faltaron dos bidones durante el traslado.'
    });
    assert.equal(result.duplicate, false);
    assert.equal(result.transfer.estado, 'cerrado_con_diferencia');
    assert.equal(result.transfer.diferenciasRecepcion.bidon20L, 2);
    assert.equal(await readCentralInventory(companyRef), 6, 'La recepción no debe volver a descontar el stock central');

    const branchBeforeRetry = await readBranchStock(companyRef);
    assert.equal(branchBeforeRetry.llenos.bidon20L, 2);
    const repeated = await callFunction('receiveBranchTransfer', adminActor.token, {
      ...partialReceipt,
      received: quantities({ bidon20L: 1 }),
      observaciones: 'Segundo intento de prueba'
    });
    assert.equal(repeated.duplicate, true);
    const branchAfterRetry = await readBranchStock(companyRef);
    assert.equal(branchAfterRetry.llenos.bidon20L, 2, 'La recepción repetida no debe sumar stock otra vez');

    const movements = await movementsForTransfer(companyRef, payload.id);
    const shortage = movements.find(item => item.tipo === 'faltante_transferencia');
    assert.ok(shortage, 'Debe existir el movimiento de faltante');
    assert.equal(shortage.impactaStock, false);
    assert.equal(shortage.quantities.bidon20L, 2);
    assert.equal(movements.filter(item => item.tipo === 'recepcion').length, 1);
    assert.equal(movements.filter(item => item.tipo === 'faltante_transferencia').length, 1);
  });
});

test('recepción completa se cierra como recibida y no genera incidencia de faltante', async () => {
  await withFixture(async ({ companyRef, adminActor }) => {
    const payload = transferPayload('recepcion-completa-001', 'branch-a', { bidon20L: 1 });
    await callFunction('createBranchTransfer', adminActor.token, payload);

    const result = await callFunction('receiveBranchTransfer', adminActor.token, {
      transferId: payload.id,
      received: quantities({ bidon20L: 1 }),
      empty: quantities(),
      observaciones: ''
    });
    assert.equal(result.transfer.estado, 'recibido');
    assert.equal(result.transfer.faltanteRegistrado, false);
    assert.equal((await readBranchStock(companyRef)).llenos.bidon20L, 1);
    const movements = await movementsForTransfer(companyRef, payload.id);
    assert.equal(movements.filter(item => item.tipo === 'recepcion').length, 1);
    assert.equal(movements.filter(item => item.tipo === 'faltante_transferencia').length, 0);
  });
});

test('encargado de otra sucursal no puede recibir la transferencia', async () => {
  await withFixture(async ({ companyId, companyRef, adminActor, authUids }) => {
    const payload = transferPayload('recepcion-no-autorizada-001', 'branch-a', { bidon20L: 1 });
    await callFunction('createBranchTransfer', adminActor.token, payload);

    const internalActor = await createActor(companyId, 'interno', {
      sucursalId: 'branch-b',
      permisosInternos: ['sucursales']
    }, authUids);

    await assert.rejects(
      callFunction('receiveBranchTransfer', internalActor.token, {
        transferId: payload.id,
        received: quantities({ bidon20L: 1 }),
        empty: quantities(),
        observaciones: ''
      }),
      error => error.status === 'PERMISSION_DENIED'
    );
    assert.equal((await readTransfer(companyRef, payload.id)).estado, 'en_transito');
    assert.equal((await readBranchStock(companyRef, 'branch-a')).llenos.bidon20L || 0, 0);
  });
});
