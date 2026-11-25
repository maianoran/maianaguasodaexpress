'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} = require('@firebase/rules-unit-testing');
const {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  query,
  where,
  getDocs,
  Timestamp
} = require('firebase/firestore');

const PROJECT_ID = 'demo-agua-soda-express';
const COMPANY_A = 'company-a';
const COMPANY_B = 'company-b';
let env;

const companyPath = (companyId, ...parts) => ['companies', companyId, ...parts];
const recordPath = (companyId, dataset, recordId) =>
  companyPath(companyId, 'operationalRecords', dataset, 'items', recordId);

function userDb(uid, claims) {
  return env.authenticatedContext(uid, claims).firestore();
}

async function seed() {
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    const future = Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const company = { status: 'active', accessUntil: future };

    await setDoc(doc(db, ...companyPath(COMPANY_A)), company);
    await setDoc(doc(db, ...companyPath(COMPANY_B)), company);

    const profiles = [
      ['admin-a', COMPANY_A, { role: 'admin', nombre: 'Admin A' }],
      ['driver-a', COMPANY_A, { role: 'repartidor', sucursalId: 'branch-a' }],
      ['driver-b', COMPANY_A, { role: 'repartidor', sucursalId: 'branch-b' }],
      ['internal-yes', COMPANY_A, { role: 'interno', sucursalId: 'branch-a', permisosInternos: ['sucursales', 'produccion', 'reparaciones'] }],
      ['internal-no', COMPANY_A, { role: 'interno', sucursalId: 'branch-a', permisosInternos: [] }],
      ['admin-b', COMPANY_B, { role: 'admin', nombre: 'Admin B' }]
    ];
    for (const [uid, companyId, profile] of profiles) {
      await setDoc(doc(db, ...companyPath(companyId, 'users', uid)), profile);
    }

    const datasets = [
      'clients', 'routes', 'sales', 'dispatchEvents', 'visitasSinCompra',
      'shifts', 'expenses', 'gpsHistory', 'gpsLocations', 'internalTaskPlans',
      'internalTaskShifts', 'productionLogs', 'repairTickets'
    ];
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'migrationControl', 'operationalRecordsV3')), {
      status: 'complete', completedAt: new Date().toISOString(), datasets
    });
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'migrationControl', 'stockControlV1')), {
      status: 'complete', completedAt: new Date().toISOString()
    });
    await setDoc(doc(db, ...companyPath(COMPANY_B, 'migrationControl', 'operationalRecordsV3')), {
      status: 'complete', completedAt: new Date().toISOString(), datasets
    });

    const records = [
      [recordPath(COMPANY_A, 'clients', 'client-a'), { id: 'client-a', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor' }],
      [recordPath(COMPANY_A, 'clients', 'client-b'), { id: 'client-b', userId: 'driver-b', ownerUid: 'driver-b', ownerRole: 'repartidor' }],
      [recordPath(COMPANY_A, 'routes', 'route-a'), { id: 'route-a', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor' }],
      [recordPath(COMPANY_A, 'sales', 'sale-a'), { id: 'sale-a', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor' }],
      [recordPath(COMPANY_A, 'sales', 'sale-b'), { id: 'sale-b', userId: 'driver-b', ownerUid: 'driver-b', ownerRole: 'repartidor' }],
      [recordPath(COMPANY_A, 'dispatchEvents', 'event-a'), { id: 'event-a', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor' }],
      [recordPath(COMPANY_A, 'productionLogs', 'production-a'), { id: 'production-a', assignedUid: 'internal-yes', assignedRole: 'interno' }],
      [recordPath(COMPANY_A, 'repairTickets', 'repair-a'), { id: 'repair-a', assignedUid: 'internal-yes', assignedRole: 'interno' }],
      [recordPath(COMPANY_B, 'clients', 'client-company-b'), { id: 'client-company-b', userId: 'admin-b', ownerUid: 'admin-b', ownerRole: 'admin' }]
    ];
    for (const [segments, data] of records) await setDoc(doc(db, ...segments), data);

    await setDoc(doc(db, ...companyPath(COMPANY_A, 'stockControl', 'current')), { inventory: [{ id: 'bidon20L', cantidad: 10 }] });
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'stockMovements', 'movement-a')), { tipo: 'entrada', quantities: { bidon20L: 5 } });
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-a')), { branchId: 'branch-a', llenos: { bidon20L: 5 } });
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-b')), { branchId: 'branch-b', llenos: { bidon20L: 8 } });
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'branchTransfers', 'transfer-a')), { id: 'transfer-a', branchId: 'branch-a', estado: 'en_transito' });
    await setDoc(doc(db, ...companyPath(COMPANY_A, 'branchTransfers', 'transfer-b')), { id: 'transfer-b', branchId: 'branch-b', estado: 'en_transito' });
  });
}

before(async () => {
  const rulesPath = path.resolve(__dirname, '..', 'firestore.rules');
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(rulesPath, 'utf8'),
      host: '127.0.0.1',
      port: 8080
    }
  });
  await env.clearFirestore();
  await seed();
});

after(async () => {
  if (env) await env.cleanup();
});

test('repartidor A puede leer sus clientes, rutas y ventas, pero no los del repartidor B', async () => {
  const db = userDb('driver-a', { companyId: COMPANY_A, role: 'repartidor' });
  await assertSucceeds(getDoc(doc(db, ...recordPath(COMPANY_A, 'clients', 'client-a'))));
  await assertFails(getDoc(doc(db, ...recordPath(COMPANY_A, 'clients', 'client-b'))));
  await assertSucceeds(getDoc(doc(db, ...recordPath(COMPANY_A, 'routes', 'route-a'))));
  await assertSucceeds(getDoc(doc(db, ...recordPath(COMPANY_A, 'sales', 'sale-a'))));
  await assertFails(getDoc(doc(db, ...recordPath(COMPANY_A, 'sales', 'sale-b'))));
});

test('repartidor solo puede consultar el stock de su sucursal', async () => {
  const db = userDb('driver-a', { companyId: COMPANY_A, role: 'repartidor' });
  await assertSucceeds(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-a'))));
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-b'))));
});

test('repartidor no puede leer inventario central, kardex global ni transferencias', async () => {
  const db = userDb('driver-a', { companyId: COMPANY_A, role: 'repartidor' });
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'stockControl', 'current'))));
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'stockMovements', 'movement-a'))));
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchTransfers', 'transfer-a'))));
});

test('interno autorizado puede leer solo su sucursal y transferencias de esa sucursal', async () => {
  const db = userDb('internal-yes', { companyId: COMPANY_A, role: 'interno' });
  await assertSucceeds(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-a'))));
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-b'))));
  await assertSucceeds(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchTransfers', 'transfer-a'))));
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchTransfers', 'transfer-b'))));
});

test('interno sin permisos no puede leer sucursales, producción ni reparaciones', async () => {
  const db = userDb('internal-no', { companyId: COMPANY_A, role: 'interno' });
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_A, 'branchStocks', 'branch-a'))));
  await assertFails(getDoc(doc(db, ...recordPath(COMPANY_A, 'productionLogs', 'production-a'))));
  await assertFails(getDoc(doc(db, ...recordPath(COMPANY_A, 'repairTickets', 'repair-a'))));
});

test('interno con permisos puede leer solo sus registros asignados', async () => {
  const db = userDb('internal-yes', { companyId: COMPANY_A, role: 'interno' });
  await assertSucceeds(getDoc(doc(db, ...recordPath(COMPANY_A, 'productionLogs', 'production-a'))));
  await assertSucceeds(getDoc(doc(db, ...recordPath(COMPANY_A, 'repairTickets', 'repair-a'))));
});

test('repartidor puede crear un cliente propio, pero no crear ventas ni cargas directamente', async () => {
  const db = userDb('driver-a', { companyId: COMPANY_A, role: 'repartidor' });
  await assertSucceeds(setDoc(doc(db, ...recordPath(COMPANY_A, 'clients', 'client-new')), {
    id: 'client-new', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor'
  }));
  await assertFails(setDoc(doc(db, ...recordPath(COMPANY_A, 'sales', 'sale-new')), {
    id: 'sale-new', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor'
  }));
  await assertFails(setDoc(doc(db, ...recordPath(COMPANY_A, 'dispatchEvents', 'event-new')), {
    id: 'event-new', userId: 'driver-a', ownerUid: 'driver-a', ownerRole: 'repartidor'
  }));
});

test('repartidor no puede cambiar el propietario de un registro existente', async () => {
  const db = userDb('driver-a', { companyId: COMPANY_A, role: 'repartidor' });
  await assertFails(updateDoc(doc(db, ...recordPath(COMPANY_A, 'clients', 'client-a')), { ownerUid: 'driver-b' }));
});

test('ningún usuario puede escribir directamente documentos de stock controlado', async () => {
  const adminDb = userDb('admin-a', { companyId: COMPANY_A, role: 'admin' });
  const driverDb = userDb('driver-a', { companyId: COMPANY_A, role: 'repartidor' });
  await assertFails(setDoc(doc(adminDb, ...companyPath(COMPANY_A, 'stockControl', 'current')), { inventory: [] }));
  await assertFails(setDoc(doc(adminDb, ...companyPath(COMPANY_A, 'branchStocks', 'branch-a')), { branchId: 'branch-a' }));
  await assertFails(setDoc(doc(adminDb, ...companyPath(COMPANY_A, 'stockMovements', 'movement-new')), { tipo: 'entrada' }));
  await assertFails(setDoc(doc(adminDb, ...companyPath(COMPANY_A, 'branchTransfers', 'transfer-new')), { id: 'transfer-new', branchId: 'branch-a' }));
  await assertFails(updateDoc(doc(driverDb, ...companyPath(COMPANY_A, 'branchStocks', 'branch-a')), { 'llenos.bidon20L': 999 }));
});

test('administrador puede leer todos los datos de su empresa, pero no los de otra empresa', async () => {
  const db = userDb('admin-a', { companyId: COMPANY_A, role: 'admin' });
  await assertSucceeds(getDoc(doc(db, ...companyPath(COMPANY_A, 'stockControl', 'current'))));
  await assertSucceeds(getDoc(doc(db, ...companyPath(COMPANY_A, 'stockMovements', 'movement-a'))));
  await assertSucceeds(getDoc(doc(db, ...recordPath(COMPANY_A, 'clients', 'client-b'))));
  await assertFails(getDoc(doc(db, ...companyPath(COMPANY_B))));
  await assertFails(getDoc(doc(db, ...recordPath(COMPANY_B, 'clients', 'client-company-b'))));
});

test('el interno autorizado puede consultar transferencias con consulta filtrada por sucursal', async () => {
  const db = userDb('internal-yes', { companyId: COMPANY_A, role: 'interno' });
  const transfers = collection(db, ...companyPath(COMPANY_A, 'branchTransfers'));
  const result = await assertSucceeds(getDocs(query(transfers, where('branchId', '==', 'branch-a'))));
  assert.equal(result.size, 1);
  assert.equal(result.docs[0].id, 'transfer-a');
});
