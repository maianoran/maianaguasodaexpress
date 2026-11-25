'use strict';

const admin = require('../compat/firebase-admin.cjs');
const { FieldValue } = require('../compat/firestore.cjs');
const crypto = require('crypto');
const { onCall, HttpsError } = require('../compat/https.cjs');

const db = admin.firestore();
const SERVER_TIME = () => FieldValue.serverTimestamp();
const STOCK_KEYS = ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc', 'dispenserNatural', 'dispenserFCNuevo', 'dispenserFCUsado', 'tapas'];
const BASE_PRICES = {
  bidon20L: 3500, bidon12L: 2500, soda15L: 1200, soda500cc: 700,
  dispenserNatural: 15000, alquilerDispenserFC: 4500, customProducts: []
};
const BASE_INVENTORY = [
  { id: 'bidon20L', nombre: 'Bidón de agua 20 L', cantidad: 0, unidad: 'unidades' },
  { id: 'bidon12L', nombre: 'Bidón de agua 12 L', cantidad: 0, unidad: 'unidades' },
  { id: 'soda15L', nombre: 'Sifón de soda 1,5 L', cantidad: 0, unidad: 'sifones (6/cajón)' },
  { id: 'soda500cc', nombre: 'Sifón de soda 500 cc', cantidad: 0, unidad: 'sifones (12/cajón)' },
  { id: 'dispenserNatural', nombre: 'Dispenser natural', cantidad: 0, unidad: 'unidades' },
  { id: 'dispenserFCNuevo', nombre: 'Dispenser frío/calor NUEVO', cantidad: 0, unidad: 'unidades' },
  { id: 'dispenserFCUsado', nombre: 'Dispenser frío/calor USADO', cantidad: 0, unidad: 'unidades' },
  { id: 'tapas', nombre: 'Tapas para bidones', cantidad: 0, unidad: 'tapas (500/caja)' }
];

function requireAuth(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  return request.auth;
}

function cleanText(value, max = 160) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function qty(value, label = 'cantidad') {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || !Number.isInteger(number)) {
    throw new HttpsError('invalid-argument', `La ${label} debe ser un número entero igual o mayor que cero.`);
  }
  return number;
}

function safeRecordDocId(dataset, id) {
  const raw = `${dataset}:${String(id || '')}`;
  return `r_${Buffer.from(raw, 'utf8').toString('base64url').slice(0, 900)}`;
}

function stableDocId(prefix, value) {
  return `${prefix}_${crypto.createHash('sha256').update(String(value)).digest('hex')}`;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function companyHasAccess(company, now = new Date()) {
  if (!company || company.status !== 'active' || !company.accessUntil) return false;
  const until = typeof company.accessUntil.toDate === 'function' ? company.accessUntil.toDate() : new Date(company.accessUntil);
  return !Number.isNaN(until.getTime()) && until.getTime() > now.getTime();
}

async function loadActor(request) {
  const auth = requireAuth(request);
  const claims = auth.token || {};
  const superAdmin = claims.superAdmin === true;
  const requestedCompany = cleanText(request.data && request.data.companyId, 140);
  const companyId = superAdmin ? requestedCompany : cleanText(claims.companyId, 140);
  if (!companyId) throw new HttpsError('invalid-argument', 'No se identificó la empresa de la operación.');
  if (!superAdmin && requestedCompany && requestedCompany !== companyId) {
    throw new HttpsError('permission-denied', 'No puedes operar sobre otra empresa.');
  }

  const companyRef = db.collection('companies').doc(companyId);
  const [companySnap, profileSnap] = await Promise.all([
    companyRef.get(), companyRef.collection('users').doc(auth.uid).get()
  ]);
  if (!companySnap.exists) throw new HttpsError('not-found', 'La empresa no existe.');
  if (!superAdmin && !companyHasAccess(companySnap.data())) {
    throw new HttpsError('failed-precondition', 'La empresa está suspendida o su período de acceso venció.');
  }
  if (!superAdmin && !profileSnap.exists) throw new HttpsError('permission-denied', 'No existe un perfil válido en esta empresa.');
  const profile = profileSnap.exists ? { id: profileSnap.id, ...profileSnap.data() } : { id: auth.uid, role: 'admin', permisosInternos: [] };
  if (!superAdmin && claims.role !== profile.role) {
    throw new HttpsError('permission-denied', 'El rol de la sesión no coincide con el perfil de la empresa. Vuelve a iniciar sesión.');
  }
  return {
    auth, uid: auth.uid, companyId, companyRef, company: companySnap.data(), profile,
    role: superAdmin ? 'admin' : profile.role, superAdmin
  };
}

function requireRoles(actor, allowed) {
  if (!actor.superAdmin && !allowed.includes(actor.role)) {
    throw new HttpsError('permission-denied', 'Tu perfil no tiene autorización para esta operación.');
  }
}

function hasInternalPermission(profile, permission) {
  return profile && profile.role === 'interno' && Array.isArray(profile.permisosInternos) && profile.permisosInternos.includes(permission);
}

async function requireStockControlReady(companyRef) {
  const [controlSnap, stateSnap] = await Promise.all([
    companyRef.collection('migrationControl').doc('stockControlV1').get(),
    companyRef.collection('stockControl').doc('current').get()
  ]);
  if (!controlSnap.exists || controlSnap.data().status !== 'complete' || !stateSnap.exists) {
    throw new HttpsError('failed-precondition', 'Falta completar la migración de inventario. Ejecuta primero migrateLegacyStockControl en modo dryRun y revisa su informe.');
  }
  return stateSnap;
}

async function requireOperationalDatasetsReady(companyRef, requiredDatasets) {
  const control = await companyRef.collection('migrationControl').doc('operationalRecordsV3').get();
  const controlData = control.exists ? control.data() : {};
  const isComplete = controlData.status === 'complete' || (!Object.prototype.hasOwnProperty.call(controlData, 'status') && !!controlData.completedAt);
  const completed = isComplete && Array.isArray(controlData.datasets) ? controlData.datasets : [];
  const missing = requiredDatasets.filter(dataset => !completed.includes(dataset));
  if (missing.length) {
    throw new HttpsError('failed-precondition', `Falta completar la migración granular de estos conjuntos: ${missing.join(', ')}. Ejecuta primero migrateLegacyOperationalRecords en modo dryRun y revisa su informe.`);
  }
}

async function readLegacyDataset(companyRef, dataset, fallback) {
  const ref = companyRef.collection('appData').doc(dataset);
  const meta = await ref.get();
  if (!meta.exists) return fallback;
  const kind = meta.data().kind || 'array';
  const chunks = await ref.collection('chunks').orderBy('index').get();
  if (kind === 'array') return chunks.docs.flatMap(doc => Array.isArray(doc.data().items) ? doc.data().items : []);
  const result = {};
  chunks.docs.forEach(doc => (doc.data().entries || []).forEach(entry => {
    if (Array.isArray(entry) && entry.length >= 2) result[entry[0]] = entry[1];
  }));
  return result;
}

async function readLegacyDatasetInTransaction(transaction, companyRef, dataset, fallback) {
  const ref = companyRef.collection('appData').doc(dataset);
  const metaSnap = await transaction.get(ref);
  if (!metaSnap.exists) return { value: fallback, ref, meta: null, chunks: [] };
  const chunksSnap = await transaction.get(ref.collection('chunks').orderBy('index'));
  const kind = metaSnap.data().kind || 'array';
  if (kind === 'array') {
    return { value: chunksSnap.docs.flatMap(doc => doc.data().items || []), ref, meta: metaSnap.data(), chunks: chunksSnap.docs };
  }
  const value = {};
  chunksSnap.docs.forEach(doc => (doc.data().entries || []).forEach(entry => {
    if (Array.isArray(entry) && entry.length >= 2) value[entry[0]] = entry[1];
  }));
  return { value, ref, meta: metaSnap.data(), chunks: chunksSnap.docs };
}

function writeLegacyObjectInTransaction(transaction, legacy, value, writerId) {
  const entries = Object.entries(value || {});
  const chunks = [];
  let current = [];
  for (const entry of entries) {
    const candidate = [...current, entry];
    if (Buffer.byteLength(JSON.stringify({ entries: candidate }), 'utf8') > 650000) {
      if (!current.length) throw new HttpsError('resource-exhausted', 'Un elemento del catálogo supera el tamaño permitido.');
      chunks.push(current);
      current = [entry];
    } else current = candidate;
  }
  if (current.length) chunks.push(current);
  if (chunks.length > 450) throw new HttpsError('resource-exhausted', 'El catálogo excede el límite seguro de actualización.');
  const chunksRef = legacy.ref.collection('chunks');
  chunks.forEach((chunk, index) => {
    const id = `chunk_${String(index).padStart(4, '0')}`;
    transaction.set(chunksRef.doc(id), { index, entries: chunk });
  });
  const keep = new Set(chunks.map((_, index) => `chunk_${String(index).padStart(4, '0')}`));
  legacy.chunks.forEach(doc => { if (!keep.has(doc.id)) transaction.delete(doc.ref); });
  transaction.set(legacy.ref, {
    kind: 'object', count: chunks.length, updatedBy: writerId, updatedAt: SERVER_TIME()
  }, { merge: true });
}

function stockStateRef(companyRef) {
  return companyRef.collection('stockControl').doc('current');
}
function branchStockRef(companyRef, branchId) {
  return companyRef.collection('branchStocks').doc(String(branchId));
}
function stockMovementRef(companyRef, movementId) {
  return companyRef.collection('stockMovements').doc(String(movementId));
}
function branchTransferCollection(companyRef) {
  return companyRef.collection('branchTransfers');
}
function operationalCollection(companyRef, dataset) {
  return companyRef.collection('operationalRecords').doc(dataset).collection('items');
}

function inventoryWithChanges(inventory, changes) {
  const list = Array.isArray(inventory) ? inventory.map(item => ({ ...item })) : BASE_INVENTORY.map(item => ({ ...item }));
  for (const [id, delta] of Object.entries(changes || {})) {
    if (!delta) continue;
    const index = list.findIndex(item => item.id === id);
    if (index < 0) throw new HttpsError('failed-precondition', `El producto ${id} no existe en el inventario.`);
    const next = Number(list[index].cantidad || 0) + Number(delta);
    if (next < 0) throw new HttpsError('failed-precondition', `Stock insuficiente de ${list[index].nombre || id}. Disponible: ${Number(list[index].cantidad || 0)}.`);
    list[index] = { ...list[index], cantidad: next };
  }
  return list;
}

function saleQuantities(sale) {
  const items = { ...(sale.items || {}) };
  const custom = Array.isArray(items.customProducts) ? items.customProducts : [];
  delete items.customProducts;
  for (const product of custom) {
    if (!product || !product.id) continue;
    items[product.id] = (items[product.id] || 0) + qty(product.cantidad, 'cantidad de producto adicional');
  }
  return Object.fromEntries(Object.entries(items).map(([key, value]) => [key, qty(value, `cantidad de ${key}`)]));
}

function validateSalePricing(sale, prices) {
  const detail = Array.isArray(sale.detalleItems) ? sale.detalleItems : [];
  if (!detail.length) throw new HttpsError('invalid-argument', 'La venta no contiene el detalle de productos.');
  const discount = sale.descuentoAplicado === true;
  const approver = cleanText(sale.autorizadoPor, 120);
  if (discount && !approver) throw new HttpsError('invalid-argument', 'El descuento requiere indicar quién lo autorizó.');
  const customProducts = Array.isArray(prices.customProducts) ? prices.customProducts : [];
  let total = 0;
  for (const line of detail) {
    const amount = qty(line.cantidad, 'cantidad del detalle');
    if (!amount) continue;
    const unit = Number(line.precioUnitario);
    const subtotal = Number(line.subtotal);
    if (!Number.isFinite(unit) || unit < 0 || !Number.isFinite(subtotal) || subtotal < 0) {
      throw new HttpsError('invalid-argument', 'El detalle contiene un precio inválido.');
    }
    if (Math.abs(roundMoney(amount * unit) - roundMoney(subtotal)) > 0.01) {
      throw new HttpsError('invalid-argument', 'El subtotal de un producto no coincide con su cantidad y precio unitario.');
    }
    const key = cleanText(line.key || line.id, 100);
    if (Object.prototype.hasOwnProperty.call(prices, key) && typeof prices[key] !== 'object') {
      const listPrice = Number(prices[key]);
      if (Number.isFinite(listPrice) && listPrice >= 0) {
        if (!discount && Math.abs(unit - listPrice) > 0.01) {
          throw new HttpsError('failed-precondition', `El precio de ${line.nombre || key} cambió. Actualiza la venta y vuelve a intentar.`);
        }
        if (discount && unit > listPrice + 0.01) {
          throw new HttpsError('failed-precondition', `El precio promocional de ${line.nombre || key} no puede superar el precio de lista.`);
        }
        if (discount && !['bidon20L', 'bidon12L'].includes(key) && Math.abs(unit - listPrice) > 0.01) {
          throw new HttpsError('failed-precondition', `El precio promocional de ${line.nombre || key} no puede modificarse desde este formulario.`);
        }
      }
    } else if (key && key !== 'otros') {
      const custom = customProducts.find(product => product.id === key && product.activo !== false);
      if (!custom) throw new HttpsError('failed-precondition', `El producto adicional ${key} ya no está activo en el catálogo.`);
      if (Math.abs(Number(custom.precio || 0) - unit) > 0.01) {
        throw new HttpsError('failed-precondition', `El precio de ${custom.nombre} cambió. Actualiza la venta y vuelve a intentar.`);
      }
    }
    total += subtotal;
  }
  if (Math.abs(roundMoney(total) - roundMoney(sale.total)) > 0.01) {
    throw new HttpsError('invalid-argument', 'El total de la venta no coincide con el detalle de productos.');
  }
  if (roundMoney(total) <= 0) throw new HttpsError('invalid-argument', 'El total de la venta debe ser mayor que cero.');
}

function driverBalanceFromDocs(eventDocs, saleDocs, uid, date) {
  const events = eventDocs.map(doc => doc.data()).filter(event => event.userId === uid && event.fecha === date);
  const sales = saleDocs.map(doc => doc.data()).filter(sale => sale.userId === uid && sale.fecha === date && !sale.anulada && sale.origen !== 'empresa');
  const keys = new Set(STOCK_KEYS.filter(key => key !== 'tapas'));
  events.forEach(event => Object.keys(event.quantities || {}).forEach(key => keys.add(key)));
  sales.forEach(sale => Object.keys(saleQuantities(sale)).forEach(key => keys.add(key)));
  const remaining = {};
  for (const key of keys) {
    const loaded = events.filter(event => event.tipo === 'carga').reduce((sum, event) => sum + Number((event.quantities || {})[key] || 0), 0);
    const returned = events.filter(event => event.tipo === 'retorno').reduce((sum, event) => sum + Number((event.quantities || {})[key] || 0), 0);
    const sold = sales.reduce((sum, sale) => sum + Number(saleQuantities(sale)[key] || 0), 0);
    remaining[key] = loaded - returned - sold;
  }
  return { events, sales, remaining, final: events.some(event => event.final === true) };
}

function movementRecord({ id, tipo, descripcion, quantities = {}, actor, referencia = '', branchId = '' }) {
  return {
    id, tipo, descripcion, referencia, quantities, branchId: branchId || null,
    actorUid: actor.uid, actorRole: actor.role, fechaHora: new Date().toISOString(),
    createdAt: SERVER_TIME()
  };
}

async function getClientByIdInTransaction(transaction, companyRef, clientId) {
  const query = operationalCollection(companyRef, 'clients').where('id', '==', clientId).limit(5);
  const snapshot = await transaction.get(query);
  return snapshot.docs;
}

exports.migrateLegacyStockControl = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin']);
  const dryRun = !request.data || request.data.dryRun !== false;
  if (!dryRun && request.data.confirm !== 'MIGRATE_STOCK_CONTROL_V1') {
    throw new HttpsError('failed-precondition', 'Falta confirm:MIGRATE_STOCK_CONTROL_V1 para copiar los datos.');
  }
  const companyRef = actor.companyRef;
  const [existingControl, existingState] = await Promise.all([
    companyRef.collection('migrationControl').doc('stockControlV1').get(),
    stockStateRef(companyRef).get()
  ]);
  if (!dryRun && existingControl.exists && existingControl.data().status === 'complete') {
    throw new HttpsError('already-exists', 'La migración de inventario ya está completa. No se sobrescribieron los datos actuales.');
  }
  if (!dryRun && existingState.exists && !existingControl.exists) {
    throw new HttpsError('failed-precondition', 'Existe stockControl/current sin un registro de migración. Se detuvo para no sobrescribir datos; requiere revisión manual.');
  }
  if (!dryRun) {
    await companyRef.collection('migrationControl').doc('stockControlV1').set({
      version: 1, status: 'in_progress', startedAt: SERVER_TIME(), startedBy: actor.uid, sourcePreserved: true
    }, { merge: true });
  }
  const [legacyInventory, legacyBranchStocks, legacyMovements, legacyTransfers, legacyPrices] = await Promise.all([
    readLegacyDataset(companyRef, 'inventory', BASE_INVENTORY),
    readLegacyDataset(companyRef, 'branchStocks', {}),
    readLegacyDataset(companyRef, 'inventoryMovements', []),
    readLegacyDataset(companyRef, 'branchTransfers', []),
    readLegacyDataset(companyRef, 'prices', BASE_PRICES)
  ]);
  const inventory = Array.isArray(legacyInventory) ? legacyInventory.map(item => ({ ...item })) : BASE_INVENTORY.map(item => ({ ...item }));
  (Array.isArray(legacyPrices && legacyPrices.customProducts) ? legacyPrices.customProducts : []).forEach(product => {
    if (product && product.id && !inventory.some(item => item.id === product.id)) {
      inventory.push({ id: product.id, nombre: cleanText(product.nombre, 100) || product.id, cantidad: 0, unidad: 'unidades' });
    }
  });
  const branchStocks = legacyBranchStocks && typeof legacyBranchStocks === 'object' && !Array.isArray(legacyBranchStocks) ? legacyBranchStocks : {};
  const movements = Array.isArray(legacyMovements) ? legacyMovements : [];
  const transfers = Array.isArray(legacyTransfers) ? legacyTransfers : [];
  const branchIds = Object.keys(branchStocks).filter(id => id !== '__central');
  const centralReturns = branchStocks.__central || { vacios: {}, movimientos: [] };
  const branchMovementCount = branchIds.reduce((sum, branchId) => sum + (Array.isArray(branchStocks[branchId]?.movimientos) ? branchStocks[branchId].movimientos.length : 0), 0);
  const centralMovementCount = Array.isArray(centralReturns.movimientos) ? centralReturns.movimientos.length : 0;
  const summary = {
    inventoryItems: inventory.length, branches: branchIds.length,
    inventoryMovements: movements.length, branchTransfers: transfers.length,
    branchMovements: branchMovementCount, centralMovements: centralMovementCount,
    centralReturnKeys: Object.keys(centralReturns.vacios || {}).length,
    sourcePreserved: true, alreadyMigrated: existingControl.exists && existingControl.data().status === 'complete',
    migrationInProgress: existingControl.exists && existingControl.data().status === 'in_progress'
  };
  if (dryRun) return { ok: true, dryRun: true, companyId: actor.companyId, summary, nextStep: 'Revisa el informe. Si coincide con los datos actuales, ejecuta con dryRun:false y confirm:MIGRATE_STOCK_CONTROL_V1.' };

  const stateData = {
    inventory, centralReturns: {
      vacios: centralReturns.vacios || {},
      movimientos: (Array.isArray(centralReturns.movimientos) ? centralReturns.movimientos : []).slice(0, 8)
    }, schemaVersion: 1, migratedAt: SERVER_TIME(), updatedAt: SERVER_TIME()
  };
  const operations = [];
  operations.push({ ref: stockStateRef(companyRef), data: stateData });
  branchIds.forEach(branchId => {
    const branch = branchStocks[branchId] || {};
    const branchMovements = Array.isArray(branch.movimientos) ? branch.movimientos : [];
    const safeBranchMovements = branchMovements.slice(0, 8).map((movement, index) => ({
      id: stableDocId('branch-summary', `${branchId}:${movement && movement.id || index}:${index}`),
      tipo: cleanText(movement && movement.tipo, 40) || 'movimiento',
      fechaHora: cleanText(movement && movement.fechaHora, 80),
      detalle: cleanText(movement && movement.tipo, 40) === 'venta' ? 'Venta de reparto' :
        cleanText(movement && movement.tipo, 40) === 'anulacion' ? 'Anulación de venta' :
        cleanText(movement && movement.tipo, 40) === 'recepcion' ? 'Recepción de carga y retorno de envases' : 'Movimiento de stock'
    }));
    operations.push({ ref: branchStockRef(companyRef, branchId), data: { ...branch, movimientos: safeBranchMovements, branchId, migratedAt: SERVER_TIME() } });
    branchMovements.forEach((movement, index) => {
      const originalId = cleanText(movement && movement.id, 140) || `branch-${branchId}-${index}`;
      operations.push({
        ref: stockMovementRef(companyRef, stableDocId('legacy-branch', `${branchId}:${originalId}:${index}`)),
        data: { ...movement, id: originalId, branchId, source: 'legacy-branch', migratedAt: SERVER_TIME() }
      });
    });
  });
  (Array.isArray(centralReturns.movimientos) ? centralReturns.movimientos : []).forEach((movement, index) => {
    const originalId = cleanText(movement && movement.id, 140) || `central-${index}`;
    operations.push({
      ref: stockMovementRef(companyRef, stableDocId('legacy-central', `${originalId}:${index}`)),
      data: { ...movement, id: originalId, branchId: null, source: 'legacy-central', migratedAt: SERVER_TIME() }
    });
  });
  movements.forEach((movement, index) => {
    const originalId = cleanText(movement && movement.id, 140) || `legacy-${index}`;
    operations.push({
      ref: stockMovementRef(companyRef, stableDocId('legacy', `${originalId}:${index}`)),
      data: { ...movement, id: originalId, source: 'legacy', migratedAt: SERVER_TIME() }
    });
  });
  transfers.forEach((transfer, index) => {
    const originalId = cleanText(transfer && transfer.id, 140) || `legacy-transfer-${index}`;
    operations.push({
      ref: branchTransferCollection(companyRef).doc(stableDocId('legacy', `${originalId}:${index}`)),
      data: { ...transfer, id: originalId, source: 'legacy', migratedAt: SERVER_TIME() }
    });
  });
  for (let index = 0; index < operations.length; index += 400) {
    const batch = db.batch();
    operations.slice(index, index + 400).forEach(operation => batch.set(operation.ref, operation.data, { merge: false }));
    await batch.commit();
  }
  await companyRef.collection('migrationControl').doc('stockControlV1').set({
    version: 1, status: 'complete', summary, sourcePreserved: true, completedAt: SERVER_TIME(), completedBy: actor.uid
  }, { merge: true });
  return { ok: true, dryRun: false, companyId: actor.companyId, summary, sourcePreserved: true };
});

exports.recordOperationalSale = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin', 'repartidor']);
  await requireStockControlReady(actor.companyRef);
  await requireOperationalDatasetsReady(actor.companyRef, ['clients', 'sales', 'visitasSinCompra']);
  const saleInput = request.data && request.data.sale;
  if (!saleInput || typeof saleInput !== 'object') throw new HttpsError('invalid-argument', 'Faltan los datos de la venta.');
  const saleId = cleanText(saleInput.id, 140);
  const clientId = cleanText(saleInput.clientId, 140);
  if (!saleId || !clientId) throw new HttpsError('invalid-argument', 'La venta necesita un identificador y un cliente.');
  const saleDate = cleanText(saleInput.fecha, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate)) throw new HttpsError('invalid-argument', 'La fecha de venta no es válida.');
  const quantities = saleQuantities(saleInput);
  delete quantities.otros;
  const companyRef = actor.companyRef;
  const clientsRef = operationalCollection(companyRef, 'clients');
  const salesRef = operationalCollection(companyRef, 'sales');
  const visitsRef = operationalCollection(companyRef, 'visitasSinCompra');
  const eventsRef = operationalCollection(companyRef, 'dispatchEvents');
  const stockRef = stockStateRef(companyRef);
  const actorIsDriver = actor.role === 'repartidor';
  if (actorIsDriver && saleInput.origen === 'empresa') throw new HttpsError('permission-denied', 'Un repartidor no puede registrar ventas de mostrador.');
  if (!actorIsDriver && saleInput.origen !== 'empresa') throw new HttpsError('invalid-argument', 'Las ventas del administrador deben quedar identificadas como ventas de empresa.');
  const branchId = actorIsDriver ? cleanText(actor.profile.sucursalId, 120) : '';
  if (actorIsDriver && saleDate !== new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date())) {
    throw new HttpsError('failed-precondition', 'Los repartidores solo pueden registrar ventas en la fecha actual.');
  }
  if (actorIsDriver && !branchId) await requireOperationalDatasetsReady(companyRef, ['dispatchEvents']);

  return db.runTransaction(async transaction => {
    const clientDocs = await getClientByIdInTransaction(transaction, companyRef, clientId);
    const eligibleClients = clientDocs.filter(doc => !actorIsDriver || doc.data().ownerUid === actor.uid);
    if (eligibleClients.length !== 1) {
      throw new HttpsError('not-found', actorIsDriver ? 'El cliente no pertenece a tu cartera.' : 'No se encontró un único registro para el cliente seleccionado.');
    }
    const clientDoc = eligibleClients[0];
    const client = clientDoc.data();
    const existingSaleQuery = await transaction.get(salesRef.where('id', '==', saleId).limit(2));
    if (existingSaleQuery.docs.length) {
      const existing = existingSaleQuery.docs[0].data();
      return { ok: true, duplicate: true, sale: existing, client, inventory: null, branchStock: null };
    }
    const priceSnapshot = await readLegacyDatasetInTransaction(transaction, companyRef, 'prices', BASE_PRICES);
    validateSalePricing(saleInput, priceSnapshot.value && typeof priceSnapshot.value === 'object' ? priceSnapshot.value : BASE_PRICES);
    const stockSnap = await transaction.get(stockRef);
    if (!stockSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    let branchSnap = null;
    let eventDocs = [];
    let priorSalesDocs = [];
    if (actorIsDriver && branchId) {
      branchSnap = await transaction.get(branchStockRef(companyRef, branchId));
      if (!branchSnap.exists) throw new HttpsError('failed-precondition', 'Tu sucursal no tiene stock inicial cargado. Solicita al administrador que registre la apertura.');
    } else if (actorIsDriver) {
      const [eventsSnap, salesSnap] = await Promise.all([
        transaction.get(eventsRef.where('ownerUid', '==', actor.uid)),
        transaction.get(salesRef.where('ownerUid', '==', actor.uid))
      ]);
      eventDocs = eventsSnap.docs;
      priorSalesDocs = salesSnap.docs;
    }
    let assignedDriver = null;
    if (!actorIsDriver) {
      const assignedCandidates = [...new Set([client.repartidorAsignadoId, client.userId, client.ownerUid].filter(Boolean).map(value => String(value)))];
      for (const candidate of assignedCandidates) {
        const assignedSnap = await transaction.get(companyRef.collection('users').doc(candidate));
        if (assignedSnap.exists && assignedSnap.data().role === 'repartidor') {
          assignedDriver = assignedSnap.id;
          break;
        }
      }
    }

    const saleOwnerUid = actorIsDriver ? actor.uid : assignedDriver;
    const saleOwnerRole = saleOwnerUid ? 'repartidor' : null;
    const sale = {
      ...saleInput,
      id: saleId,
      clientId,
      userId: actor.uid,
      sucursalId: branchId,
      origen: actorIsDriver ? 'reparto' : 'empresa',
      repartidorAsignadoId: assignedDriver || (actorIsDriver ? actor.uid : ''),
      ownerUid: saleOwnerUid || null,
      ownerRole: saleOwnerRole,
      operationalRecordId: safeRecordDocId('sales', saleId),
      createdBy: actor.uid,
      updatedAt: new Date().toISOString(),
      anulada: false
    };
    const clientName = `${client.apellido || ''}, ${client.nombre || ''}`.replace(/^, /, '').trim();
    sale.clientName = clientName || sale.clientName || '';
    sale.clientAddress = client.direccion || '';
    sale.clientPhone = client.celular || '';

    const stockData = stockSnap.data();
    let nextInventory = Array.isArray(stockData.inventory) ? stockData.inventory.map(item => ({ ...item })) : BASE_INVENTORY.map(item => ({ ...item }));
    let nextBranchStock = null;
    const caps = Number(quantities.bidon20L || 0) + Number(quantities.bidon12L || 0);
    if (actorIsDriver && branchId) {
      const branch = branchSnap.data();
      const full = { ...(branch.llenos || {}) };
      const empty = { ...(branch.vacios || {}) };
      for (const [key, amount] of Object.entries(quantities)) {
        if (amount <= 0) continue;
        if (Number(full[key] || 0) < amount) throw new HttpsError('failed-precondition', `Stock insuficiente en tu sucursal para ${key}. Disponible: ${Number(full[key] || 0)}.`);
        full[key] = Number(full[key] || 0) - amount;
        if (['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].includes(key)) {
          const transient = saleInput.envasesTransitorios && saleInput.envasesTransitorios[key] === true;
          if (!transient) empty[key] = Number(empty[key] || 0) + amount;
        }
      }
      const branchMovement = { id: stableDocId('branch-sale-summary', saleId), tipo: 'venta', fechaHora: new Date().toISOString(), detalle: 'Venta de reparto' };
      nextBranchStock = { ...branch, branchId, llenos: full, vacios: empty, movimientos: [branchMovement, ...(branch.movimientos || [])].slice(0, 300), updatedAt: new Date().toISOString() };
    } else if (actorIsDriver) {
      const balance = driverBalanceFromDocs(eventDocs, priorSalesDocs, actor.uid, saleDate);
      if (balance.final) throw new HttpsError('failed-precondition', 'El administrador ya hizo el control final de este repartidor para esta fecha.');
      for (const [key, amount] of Object.entries(quantities)) {
        if (Number(balance.remaining[key] || 0) < amount) throw new HttpsError('failed-precondition', `Carga insuficiente para ${key}. Disponible: ${Number(balance.remaining[key] || 0)}.`);
      }
      if (caps > Number(nextInventory.find(item => item.id === 'tapas')?.cantidad || 0)) {
        throw new HttpsError('failed-precondition', 'No hay tapas suficientes en el depósito central.');
      }
      nextInventory = inventoryWithChanges(nextInventory, { tapas: -caps });
    } else {
      const deltas = {};
      for (const [key, amount] of Object.entries(quantities)) deltas[key] = -amount;
      if (caps) deltas.tapas = -caps;
      nextInventory = inventoryWithChanges(nextInventory, deltas);
    }

    const currentTrans = client.transitoriosActivos || {};
    const transitory = saleInput.envasesTransitorios || {};
    const nextTrans = {
      bidon20L: Number(currentTrans.bidon20L || 0) + (transitory.bidon20L ? Number(quantities.bidon20L || 0) : 0),
      bidon12L: Number(currentTrans.bidon12L || 0) + (transitory.bidon12L ? Number(quantities.bidon12L || 0) : 0),
      soda15L: Number(currentTrans.soda15L || 0) + (transitory.soda15L ? Number(quantities.soda15L || 0) : 0),
      soda500cc: Number(currentTrans.soda500cc || 0) + (transitory.soda500cc ? Number(quantities.soda500cc || 0) : 0)
    };
    const nextClientStock = { ...(client.stock || {}) };
    ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => {
      nextClientStock[key] = Number(nextClientStock[key] || 0) + Number(quantities[key] || 0);
    });
    const isCredit = String(sale.medioPago || '').toLowerCase().includes('fiado');
    const updatedClient = {
      ...client,
      stock: nextClientStock,
      bidonTransitorio: Object.values(nextTrans).some(value => Number(value) > 0),
      transitoriosActivos: nextTrans,
      deuda: isCredit ? Number(client.deuda || 0) + Number(sale.total || 0) : Number(client.deuda || 0),
      historialDeuda: isCredit ? [ ...(client.historialDeuda || []), { id: `d_${saleId}`, fecha: saleDate, monto: Number(sale.total || 0), concepto: 'Compra a crédito', abonado: false } ] : (client.historialDeuda || []),
      updatedAt: new Date().toISOString()
    };
    const visitId = `visit_sale_${saleId}`;
    const visit = {
      id: visitId, clientId, fecha: saleDate, fechaHoraISO: sale.fechaHora || new Date().toISOString(),
      timestamp: new Date(sale.fechaHora || Date.now()).toLocaleString('es-AR'),
      userId: actor.uid, userName: `${actor.profile.nombre || ''} ${actor.profile.apellido || ''}`.trim(),
      estado: 'compro', reason: 'Compró', saleId,
      ownerUid: saleOwnerUid || null, ownerRole: saleOwnerRole,
      operationalRecordId: safeRecordDocId('visitasSinCompra', visitId),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    const saleRef = salesRef.doc(safeRecordDocId('sales', saleId));
    const visitRef = visitsRef.doc(safeRecordDocId('visitasSinCompra', visitId));
    const movementId = stableDocId('sale', saleId);
    const movementQuantities = actorIsDriver && branchId
      ? Object.fromEntries(Object.entries(quantities).map(([key, value]) => [key, -value]))
      : actorIsDriver
        ? { tapas: -caps }
        : { ...Object.fromEntries(Object.entries(quantities).map(([key, value]) => [key, -value])), tapas: -caps };

    transaction.set(saleRef, sale);
    transaction.set(clientDoc.ref, updatedClient);
    transaction.set(visitRef, visit);
    if (actorIsDriver && branchId) transaction.set(branchStockRef(companyRef, branchId), nextBranchStock);
    if (Object.entries(movementQuantities).some(([, value]) => Number(value) !== 0)) {
      transaction.set(stockMovementRef(companyRef, movementId), movementRecord({
        id: movementId, tipo: 'venta', descripcion: `Venta ${saleId}${actorIsDriver ? ' (reparto)' : ' (empresa)'}`,
        referencia: saleId, quantities: movementQuantities, actor, branchId
      }));
    }
    if (!(actorIsDriver && branchId)) transaction.set(stockRef, { ...stockData, inventory: nextInventory, updatedAt: SERVER_TIME() }, { merge: true });
    return { ok: true, duplicate: false, sale, client: updatedClient, visit, inventory: actorIsDriver ? null : nextInventory, branchStock: nextBranchStock };
  });
});

exports.cancelOperationalSale = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin', 'repartidor']);
  await requireStockControlReady(actor.companyRef);
  await requireOperationalDatasetsReady(actor.companyRef, ['clients', 'sales', 'visitasSinCompra']);
  const saleId = cleanText(request.data && request.data.saleId, 140);
  if (!saleId) throw new HttpsError('invalid-argument', 'Falta el identificador de la venta.');
  const companyRef = actor.companyRef;
  const salesRef = operationalCollection(companyRef, 'sales');
  const clientsRef = operationalCollection(companyRef, 'clients');
  const visitsRef = operationalCollection(companyRef, 'visitasSinCompra');
  const stockRef = stockStateRef(companyRef);
  return db.runTransaction(async transaction => {
    const saleQuery = await transaction.get(salesRef.where('id', '==', saleId).limit(3));
    if (saleQuery.docs.length !== 1) throw new HttpsError('not-found', 'No se encontró una única venta para anular.');
    const saleDoc = saleQuery.docs[0];
    const sale = saleDoc.data();
    if (sale.anulada) return { ok: true, duplicate: true, sale, client: null, inventory: null, branchStock: null };
    if (actor.role === 'repartidor' && (sale.userId !== actor.uid || sale.ownerUid !== actor.uid || sale.origen === 'empresa')) {
      throw new HttpsError('permission-denied', 'Solo puedes solicitar la anulación de tus propias ventas de reparto.');
    }
    const clientDocs = await getClientByIdInTransaction(transaction, companyRef, sale.clientId);
    const matchingClient = clientDocs.find(doc => actor.role !== 'repartidor' || doc.data().ownerUid === actor.uid);
    if (!matchingClient) throw new HttpsError('not-found', 'No se encontró el cliente asociado a la venta.');
    const client = matchingClient.data();
    const stockSnap = await transaction.get(stockRef);
    if (!stockSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    const saleBranchId = cleanText(sale.sucursalId, 120);
    let branchSnap = null;
    if (saleBranchId) branchSnap = await transaction.get(branchStockRef(companyRef, saleBranchId));
    const visitsSnap = await transaction.get(visitsRef.where('saleId', '==', saleId));
    const stockData = stockSnap.data();
    const nextInventory = Array.isArray(stockData.inventory) ? stockData.inventory.map(item => ({ ...item })) : BASE_INVENTORY.map(item => ({ ...item }));
    const quantities = saleQuantities(sale);
    delete quantities.otros;
    const caps = Number(quantities.bidon20L || 0) + Number(quantities.bidon12L || 0);
    let nextBranchStock = null;
    const companySale = sale.origen === 'empresa';
    if (saleBranchId) {
      if (!branchSnap || !branchSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el stock de la sucursal de la venta.');
      const branch = branchSnap.data();
      const full = { ...(branch.llenos || {}) };
      const empty = { ...(branch.vacios || {}) };
      for (const [key, amount] of Object.entries(quantities)) {
        if (key === 'otros') continue;
        full[key] = Number(full[key] || 0) + amount;
        if (['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].includes(key) && !(sale.envasesTransitorios && sale.envasesTransitorios[key] === true)) {
          empty[key] = Math.max(0, Number(empty[key] || 0) - amount);
        }
      }
      const branchMovement = { id: stableDocId('branch-cancel-summary', saleId), tipo: 'anulacion', fechaHora: new Date().toISOString(), detalle: 'Anulación de venta' };
      nextBranchStock = { ...branch, branchId: saleBranchId, llenos: full, vacios: empty, movimientos: [branchMovement, ...(branch.movimientos || [])].slice(0, 300), updatedAt: new Date().toISOString() };
    } else {
      const deltas = {};
      if (companySale) Object.entries(quantities).forEach(([key, value]) => { deltas[key] = value; });
      if (caps) deltas.tapas = caps;
      Object.keys(deltas).forEach(key => { if (deltas[key] === 0) delete deltas[key]; });
      Object.assign(nextInventory, inventoryWithChanges(nextInventory, deltas));
    }
    const isCredit = String(sale.medioPago || '').toLowerCase().includes('fiado');
    const nextClientStock = { ...(client.stock || {}) };
    ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => {
      nextClientStock[key] = Math.max(0, Number(nextClientStock[key] || 0) - Number(quantities[key] || 0));
    });
    const nextClientTrans = { ...(client.transitoriosActivos || {}) };
    ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => {
      if (sale.envasesTransitorios && sale.envasesTransitorios[key] === true) {
        nextClientTrans[key] = Math.max(0, Number(nextClientTrans[key] || 0) - Number(quantities[key] || 0));
      }
    });
    const updatedClient = {
      ...client,
      stock: nextClientStock,
      transitoriosActivos: nextClientTrans,
      bidonTransitorio: Object.values(nextClientTrans).some(value => Number(value) > 0),
      deuda: isCredit ? Math.max(0, Number(client.deuda || 0) - Number(sale.total || 0)) : Number(client.deuda || 0),
      historialDeuda: isCredit ? (client.historialDeuda || []).filter(entry => entry.id !== `d_${saleId}`) : (client.historialDeuda || []),
      updatedAt: new Date().toISOString()
    };
    const updatedSale = { ...sale, anulada: true, anuladaPor: actor.uid, anuladaEn: new Date().toISOString(), updatedAt: new Date().toISOString() };
    transaction.set(saleDoc.ref, updatedSale, { merge: true });
    transaction.set(matchingClient.ref, updatedClient, { merge: true });
    if (nextBranchStock) transaction.set(branchStockRef(companyRef, saleBranchId), nextBranchStock);
    else transaction.set(stockRef, { ...stockData, inventory: nextInventory, updatedAt: SERVER_TIME() }, { merge: true });
    visitsSnap.docs.forEach(doc => transaction.set(doc.ref, { estado: 'venta_anulada', reason: 'Venta anulada', updatedAt: new Date().toISOString() }, { merge: true }));
    const movementId = stableDocId('cancel-sale', saleId);
    transaction.set(stockMovementRef(companyRef, movementId), movementRecord({
      id: movementId, tipo: 'anulacion', descripcion: `Anulación de venta ${saleId} y restitución de stock`,
      referencia: saleId, quantities: saleBranchId ? Object.fromEntries(Object.entries(quantities).map(([key, value]) => [key, value])) : { ...Object.fromEntries(companySale ? Object.entries(quantities) : []), tapas: caps }, actor, branchId: saleBranchId
    }));
    return { ok: true, duplicate: false, sale: updatedSale, client: updatedClient, inventory: actor.role === 'admin' ? nextInventory : null, branchStock: nextBranchStock };
  });
});

exports.adjustCentralInventory = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin']);
  await requireStockControlReady(actor.companyRef);
  const data = request.data || {};
  const itemId = cleanText(data.itemId, 100);
  const type = cleanText(data.type, 20);
  const amount = qty(data.quantity, 'cantidad');
  const note = cleanText(data.note, 240) || 'Movimiento manual de stock';
  const operationId = cleanText(data.operationId, 160) || `adjust_${crypto.randomUUID()}`;
  const movementId = stableDocId('manual-adjust', operationId);
  if (!['entrada', 'salida', 'ajuste'].includes(type) || !itemId) throw new HttpsError('invalid-argument', 'Tipo de movimiento o producto inválido.');
  return db.runTransaction(async transaction => {
    const ref = stockStateRef(actor.companyRef);
    const [snap, movementSnap] = await Promise.all([
      transaction.get(ref), transaction.get(stockMovementRef(actor.companyRef, movementId))
    ]);
    if (!snap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    const state = snap.data();
    if (movementSnap.exists) return { ok: true, duplicate: true, inventory: state.inventory || [], movement: { id: movementId, tipo: type, descripcion: note, quantities: movementSnap.data().quantities || {} } };
    const inventory = (state.inventory || []).map(item => ({ ...item }));
    const index = inventory.findIndex(item => item.id === itemId);
    if (index < 0) throw new HttpsError('not-found', 'El producto no existe en el inventario.');
    const before = Number(inventory[index].cantidad || 0);
    const after = type === 'ajuste' ? amount : type === 'entrada' ? before + amount : before - amount;
    if (after < 0) throw new HttpsError('failed-precondition', 'El egreso es mayor que el stock disponible.');
    inventory[index] = { ...inventory[index], cantidad: after };
    transaction.set(ref, { ...state, inventory, updatedAt: SERVER_TIME() }, { merge: true });
    transaction.create(stockMovementRef(actor.companyRef, movementId), movementRecord({
      id: movementId, tipo: type, descripcion: note, quantities: { [itemId]: after - before }, actor
    }));
    return { ok: true, inventory, movement: { id: movementId, tipo: type, descripcion: note, quantities: { [itemId]: after - before }, fechaHora: new Date().toISOString() } };
  });
});

exports.createInventoryProduct = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin']);
  await requireStockControlReady(actor.companyRef);
  const data = request.data || {};
  const name = cleanText(data.name, 100);
  const price = Number(data.price || 0);
  const initialQuantity = qty(data.quantity, 'existencia inicial');
  const operationId = cleanText(data.operationId, 160) || `new-product_${crypto.randomUUID()}`;
  const productId = `prod_${crypto.createHash('sha256').update(operationId).digest('hex').slice(0, 18)}`;
  const movementId = stableDocId('create-product', operationId);
  if (!name || !Number.isFinite(price) || price < 0) throw new HttpsError('invalid-argument', 'Nombre o precio de producto inválido.');
  return db.runTransaction(async transaction => {
    const stateRef = stockStateRef(actor.companyRef);
    const [stateSnap, movementSnap] = await Promise.all([
      transaction.get(stateRef), transaction.get(stockMovementRef(actor.companyRef, movementId))
    ]);
    if (!stateSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    const legacyPrices = await readLegacyDatasetInTransaction(transaction, actor.companyRef, 'prices', BASE_PRICES);
    const state = stateSnap.data();
    const inventory = (state.inventory || []).map(item => ({ ...item }));
    if (movementSnap.exists) {
      const existingProduct = inventory.find(item => item.id === productId);
      return { ok: true, duplicate: true, product: existingProduct || { id: productId, nombre: name, cantidad: initialQuantity, unidad: 'unidades' }, inventory, prices: legacyPrices.value || BASE_PRICES };
    }
    if (inventory.some(item => String(item.nombre || '').toLowerCase() === name.toLowerCase())) {
      throw new HttpsError('already-exists', 'Ya existe un producto con ese nombre.');
    }
    inventory.push({ id: productId, nombre: name, cantidad: initialQuantity, unidad: 'unidades' });
    const prices = { ...BASE_PRICES, ...(legacyPrices.value || {}) };
    const customProducts = Array.isArray(prices.customProducts) ? prices.customProducts.slice() : [];
    customProducts.push({ id: productId, nombre: name, precio: price, activo: true });
    prices.customProducts = customProducts;
    writeLegacyObjectInTransaction(transaction, legacyPrices, prices, actor.uid);
    transaction.set(stateRef, { ...state, inventory, updatedAt: SERVER_TIME() }, { merge: true });
    transaction.create(stockMovementRef(actor.companyRef, movementId), movementRecord({
      id: movementId, tipo: 'alta', descripcion: `Alta de producto ${name}`, quantities: { [productId]: initialQuantity }, actor
    }));
    return { ok: true, product: { id: productId, nombre: name, cantidad: initialQuantity, unidad: 'unidades' }, inventory, prices };
  });
});

exports.recordProduction = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin', 'interno']);
  await requireStockControlReady(actor.companyRef);
  await requireOperationalDatasetsReady(actor.companyRef, ['productionLogs']);
  const data = request.data || {};
  const targetUid = actor.role === 'admin' ? cleanText(data.ownerUid, 140) : actor.uid;
  if (!targetUid) throw new HttpsError('invalid-argument', 'Selecciona el usuario interno responsable.');
  const quantities = {};
  ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => { quantities[key] = qty((data.quantities || {})[key] || 0, `cantidad de ${key}`); });
  if (!Object.values(quantities).some(Boolean)) throw new HttpsError('invalid-argument', 'Ingresa al menos una cantidad de producción.');
  const notes = cleanText(data.observaciones, 500);
  const recordId = cleanText(data.id, 140) || `prod_${crypto.randomUUID()}`;
  const companyRef = actor.companyRef;
  return db.runTransaction(async transaction => {
    const [stateSnap, targetSnap, duplicateSnap] = await Promise.all([
      transaction.get(stockStateRef(companyRef)),
      transaction.get(companyRef.collection('users').doc(targetUid)),
      transaction.get(operationalCollection(companyRef, 'productionLogs').where('id', '==', recordId).limit(1))
    ]);
    if (!stateSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    if (!targetSnap.exists || targetSnap.data().role !== 'interno') throw new HttpsError('not-found', 'El usuario responsable no es un interno válido.');
    if (actor.role === 'interno' && (!hasInternalPermission(actor.profile, 'produccion') || targetUid !== actor.uid)) {
      throw new HttpsError('permission-denied', 'No tienes autorización vigente para registrar producción.');
    }
    if (duplicateSnap.docs.length) return { ok: true, duplicate: true, log: duplicateSnap.docs[0].data(), inventory: stateSnap.data().inventory || [] };
    const state = stateSnap.data();
    const changes = Object.fromEntries(Object.entries(quantities).filter(([, value]) => value > 0));
    const inventory = inventoryWithChanges(state.inventory || BASE_INVENTORY, changes);
    const log = {
      id: recordId, userId: targetUid, fecha: new Date().toISOString().slice(0, 10), fechaHora: new Date().toISOString(),
      ...quantities, observaciones: notes, createdBy: actor.uid,
      assignedUid: targetUid, assignedRole: 'interno',
      operationalRecordId: safeRecordDocId('productionLogs', recordId),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    transaction.set(stockStateRef(companyRef), { ...state, inventory, updatedAt: SERVER_TIME() }, { merge: true });
    transaction.create(operationalCollection(companyRef, 'productionLogs').doc(safeRecordDocId('productionLogs', recordId)), log);
    const movementId = stableDocId('production', recordId);
    transaction.create(stockMovementRef(companyRef, movementId), movementRecord({
      id: movementId, tipo: 'produccion', referencia: recordId,
      descripcion: `Producción diaria registrada por ${targetSnap.data().nombre || 'interno'}`,
      quantities: changes, actor
    }));
    return { ok: true, duplicate: false, log, inventory: actor.role === 'admin' ? inventory : null };
  });
});

exports.setBranchOpeningStock = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin']);
  await requireStockControlReady(actor.companyRef);
  const data = request.data || {};
  const branchId = cleanText(data.branchId, 120);
  if (!branchId) throw new HttpsError('invalid-argument', 'Selecciona una sucursal.');
  const full = {}, empty = {};
  ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => {
    full[key] = qty((data.full || {})[key] || 0, `stock lleno de ${key}`);
    empty[key] = qty((data.empty || {})[key] || 0, `stock vacío de ${key}`);
  });
  const operationId = cleanText(data.operationId, 160) || `opening_${crypto.randomUUID()}`;
  const movementId = stableDocId('branch-opening', operationId);
  return db.runTransaction(async transaction => {
    const ref = branchStockRef(actor.companyRef, branchId);
    const [snap, movementSnap] = await Promise.all([
      transaction.get(ref), transaction.get(stockMovementRef(actor.companyRef, movementId))
    ]);
    const previous = snap.exists ? snap.data() : {};
    if (movementSnap.exists) return { ok: true, duplicate: true, branchStock: previous };

    const movement = { id: movementId, tipo: 'apertura', fechaHora: new Date().toISOString(), detalle: cleanText(data.note, 240) || 'Carga de stock inicial por administrador' };
    const next = { ...previous, branchId, llenos: full, vacios: empty, movimientos: [movement, ...(previous.movimientos || [])].slice(0, 300), updatedAt: new Date().toISOString() };
    transaction.set(ref, next);
    transaction.create(stockMovementRef(actor.companyRef, movementId), movementRecord({
      id: movementId, tipo: 'apertura_sucursal', descripcion: movement.detalle,
      quantities: { ...Object.fromEntries(Object.entries(full).map(([key,value]) => [key, value - Number((previous.llenos || {})[key] || 0)])),
        ...Object.fromEntries(Object.entries(empty).map(([key,value]) => [`vacio_${key}`, value - Number((previous.vacios || {})[key] || 0)])) },
      actor, branchId
    }));
    return { ok: true, branchStock: next };
  });
});

exports.createBranchTransfer = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin']);
  await requireStockControlReady(actor.companyRef);
  const data = request.data || {};
  const branchId = cleanText(data.branchId, 120);
  const quantities = {};
  ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => {
    quantities[key] = qty((data.quantities || {})[key] || 0, `cantidad de ${key}`);
  });
  if (!branchId || !Object.values(quantities).some(Boolean)) {
    throw new HttpsError('invalid-argument', 'Selecciona una sucursal e ingresa al menos una cantidad.');
  }
  const observaciones = cleanText(data.observaciones, 500);
  const transferId = cleanText(data.id, 140) || `bt_${crypto.randomUUID()}`;
  const operationHash = crypto.createHash('sha256').update(JSON.stringify({
    actorUid: actor.uid, branchId, quantities, observaciones
  })).digest('hex');

  return db.runTransaction(async transaction => {
    const [stateSnap, existingSnap] = await Promise.all([
      transaction.get(stockStateRef(actor.companyRef)),
      transaction.get(branchTransferCollection(actor.companyRef).where('id', '==', transferId).limit(2))
    ]);
    if (!stateSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    if (existingSnap.docs.length > 1) {
      throw new HttpsError('failed-precondition', 'El identificador de transferencia aparece duplicado en el historial. Revisa el historial antes de continuar.');
    }
    if (existingSnap.docs.length === 1) {
      const existing = existingSnap.docs[0].data();
      const legacyPayloadMatches = existing.branchId === branchId &&
        JSON.stringify(existing.quantities || {}) === JSON.stringify(quantities) &&
        cleanText(existing.observaciones, 500) === observaciones &&
        (existing.salidaPor === actor.uid || existing.createdBy === actor.uid);
      const sameOperation = existing.operationHash
        ? existing.operationHash === operationHash
        : legacyPayloadMatches;
      if (!sameOperation) {
        throw new HttpsError('already-exists', 'Este identificador ya fue utilizado con otros datos. No se creó otra transferencia ni se volvió a descontar stock.');
      }
      return { ok: true, duplicate: true, transfer: existing, inventory: stateSnap.data().inventory || [] };
    }

    const legacyBranches = await readLegacyDatasetInTransaction(transaction, actor.companyRef, 'branches', []);
    const branchRecords = Array.isArray(legacyBranches.value)
      ? legacyBranches.value
      : Object.values(legacyBranches.value || {});
    let branch = branchRecords.find(item => item && String(item.id) === branchId);
    // Compatibilidad con la sucursal principal predeterminada de empresas nuevas,
    // que todavía no tienen un documento appData/branches persistido.
    if (!branch && !legacyBranches.meta && branchId === 'branch-main') {
      branch = { id: 'branch-main', nombre: 'Sucursal principal', localidad: '' };
    }
    if (!branch) throw new HttpsError('not-found', 'La sucursal seleccionada no existe en el registro de esta empresa. Actualiza la pantalla e inténtalo nuevamente.');
    const branchName = cleanText(branch.nombre, 120);
    const branchLocality = cleanText(branch.localidad, 120);
    if (!branchName) throw new HttpsError('failed-precondition', 'La sucursal no tiene un nombre válido registrado.');

    const state = stateSnap.data();
    const deltas = Object.fromEntries(Object.entries(quantities)
      .filter(([, value]) => value > 0)
      .map(([key, value]) => [key, -value]));
    const inventory = inventoryWithChanges(state.inventory || BASE_INVENTORY, deltas);
    const now = new Date().toISOString();
    const transfer = {
      id: transferId,
      branchId,
      branchName,
      localidad: branchLocality,
      quantities,
      observaciones,
      operationHash,
      estado: 'en_transito',
      salidaFechaHora: now,
      salidaPor: actor.uid,
      recibido: {},
      vaciosEnviados: {},
      createdBy: actor.uid,
      createdAt: now,
      updatedAt: now
    };
    const transferRef = branchTransferCollection(actor.companyRef).doc(safeRecordDocId('branchTransfers', transferId));
    transaction.set(stockStateRef(actor.companyRef), { ...state, inventory, updatedAt: SERVER_TIME() }, { merge: true });
    transaction.create(transferRef, transfer);
    const movementId = stableDocId('branch-transfer-out', transferId);
    transaction.create(stockMovementRef(actor.companyRef, movementId), movementRecord({
      id: movementId,
      tipo: 'salida_sucursal',
      referencia: transferId,
      descripcion: `Carga enviada a ${branchName}`,
      quantities: deltas,
      actor,
      branchId
    }));
    return { ok: true, duplicate: false, transfer, inventory };
  });
});

exports.receiveBranchTransfer = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin', 'interno']);
  await requireStockControlReady(actor.companyRef);
  const data = request.data || {};
  const transferId = cleanText(data.transferId, 140);
  if (!transferId) throw new HttpsError('invalid-argument', 'Falta el identificador de la transferencia.');
  return db.runTransaction(async transaction => {
    const query = await transaction.get(branchTransferCollection(actor.companyRef).where('id', '==', transferId).limit(2));
    if (query.docs.length !== 1) throw new HttpsError('not-found', 'No se encontró una única transferencia.');
    const transferDoc = query.docs[0];
    const transfer = transferDoc.data();
    if (actor.role === 'interno' && (!hasInternalPermission(actor.profile, 'sucursales') || actor.profile.sucursalId !== transfer.branchId)) {
      throw new HttpsError('permission-denied', 'Solo el encargado autorizado de esta sucursal puede confirmar la recepción.');
    }
    if (['recibido', 'cerrado_con_diferencia'].includes(transfer.estado)) return { ok: true, duplicate: true, transfer, branchStock: null, centralReturns: null };
    if (transfer.estado !== 'en_transito') throw new HttpsError('failed-precondition', 'La transferencia no está pendiente de recepción.');
    const [branchSnap, stateSnap] = await Promise.all([
      transaction.get(branchStockRef(actor.companyRef, transfer.branchId)),
      transaction.get(stockStateRef(actor.companyRef))
    ]);
    if (!stateSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el control de stock central.');
    const branch = branchSnap.exists ? branchSnap.data() : { branchId: transfer.branchId, llenos: {}, vacios: {}, movimientos: [] };
    const received = {}, empties = {};
    ['bidon20L', 'bidon12L', 'soda15L', 'soda500cc'].forEach(key => {
      received[key] = qty((data.received || {})[key] == null ? (transfer.quantities || {})[key] || 0 : (data.received || {})[key], `recepción de ${key}`);
      if (received[key] > Number((transfer.quantities || {})[key] || 0)) throw new HttpsError('failed-precondition', `La cantidad recibida de ${key} supera la cantidad enviada.`);
      empties[key] = qty((data.empty || {})[key] || 0, `envases vacíos de ${key}`);
      if (empties[key] > Number((branch.vacios || {})[key] || 0)) throw new HttpsError('failed-precondition', `La sucursal no tiene tantos envases vacíos de ${key}.`);
    });
    const full = { ...(branch.llenos || {}) };
    const empty = { ...(branch.vacios || {}) };
    const centralReturns = { ...((stateSnap.data().centralReturns) || {}), vacios: { ...((stateSnap.data().centralReturns || {}).vacios || {}) } };
    Object.keys(received).forEach(key => { full[key] = Number(full[key] || 0) + received[key]; });
    Object.keys(empties).forEach(key => {
      empty[key] = Number(empty[key] || 0) - empties[key];
      centralReturns.vacios[key] = Number(centralReturns.vacios[key] || 0) + empties[key];
    });
    const now = new Date().toISOString();
    const movement = { id: stableDocId('branch-receipt-summary', transferId), tipo: 'recepcion', fechaHora: now, detalle: 'Recepción de carga y retorno de vacíos' };
    centralReturns.movimientos = [movement, ...(centralReturns.movimientos || [])].slice(0, 300);
    const nextBranch = { ...branch, branchId: transfer.branchId, llenos: full, vacios: empty, movimientos: [movement, ...(branch.movimientos || [])].slice(0, 300), updatedAt: now };
    const diferenciasRecepcion = Object.fromEntries(Object.keys(received)
      .map(key => [key, Math.max(0, Number((transfer.quantities || {})[key] || 0) - received[key])])
      .filter(([, value]) => value > 0));

    const hasDifferences = Object.keys(diferenciasRecepcion).length > 0;
    const observacionesRecepcion = cleanText(data.observaciones, 500);

    if (hasDifferences && !observacionesRecepcion) {
      throw new HttpsError(
        'failed-precondition',
        'Hay mercaderia faltante. Debes explicar la diferencia antes de cerrar la transferencia.'
      );
    }

    const updatedTransfer = {
      ...transfer, estado: hasDifferences ? 'cerrado_con_diferencia' : 'recibido', llegadaFechaHora: now, recibido: received, vaciosEnviados: empties,
      diferenciasRecepcion,
      observacionesRecepcion, otrosElementos: cleanText(data.otrosElementos, 240),
      recibidoPor: actor.uid,
      faltanteRegistrado: hasDifferences,
      faltanteFechaHora: hasDifferences ? now : null,
      faltanteRegistradoPor: hasDifferences ? actor.uid : null,
      tipoCierreDiferencia: hasDifferences
        ? (Object.values(received).every(value => value === 0) ? 'faltante_total' : 'parcial')
        : null,
      updatedAt: now
    };
    transaction.set(branchStockRef(actor.companyRef, transfer.branchId), nextBranch);
    transaction.set(stockStateRef(actor.companyRef), { ...stateSnap.data(), centralReturns, updatedAt: SERVER_TIME() }, { merge: true });
    transaction.set(transferDoc.ref, updatedTransfer, { merge: true });
    const movementId = stableDocId('branch-transfer-in', transferId);
    transaction.create(stockMovementRef(actor.companyRef, movementId), movementRecord({
      id: movementId, tipo: 'recepcion', referencia: transferId,
      descripcion: 'Recepción de carga y retorno de envases vacíos', quantities: received, actor, branchId: transfer.branchId
    }));
    if (hasDifferences) {
      const shortageMovementId = stableDocId('branch-transfer-shortage', transferId);

      const shortageMovement = movementRecord({
        id: shortageMovementId,
        tipo: 'faltante_transferencia',
        referencia: transferId,
        descripcion: `Faltante reportado en transferencia a ${transfer.branchName || transfer.branchId}`,
        quantities: diferenciasRecepcion,
        actor,
        branchId: transfer.branchId
      });

      transaction.create(
        stockMovementRef(actor.companyRef, shortageMovementId),
        {
          ...shortageMovement,
          impactaStock: false,
          incidencia: true,
          cantidadesEnviadas: transfer.quantities || {},
          cantidadesRecibidas: received,
          observaciones: observacionesRecepcion,
          reportadoPor: actor.uid,
          reportadoEn: now
        }
      );
    }

    return { ok: true, duplicate: false, transfer: updatedTransfer, branchStock: nextBranch, centralReturns: actor.role === 'admin' ? centralReturns : null };
  });
});

exports.recordDispatchEvent = onCall(async request => {
  const actor = await loadActor(request);
  requireRoles(actor, ['admin']);
  await requireStockControlReady(actor.companyRef);
  await requireOperationalDatasetsReady(actor.companyRef, ['sales', 'dispatchEvents']);
  const data = request.data || {};
  const userId = cleanText(data.userId, 140);
  const eventId = cleanText(data.id, 140) || `dc_${crypto.randomUUID()}`;
  const date = cleanText(data.fecha, 10);
  const type = cleanText(data.tipo, 20);
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !['carga', 'retorno'].includes(type)) {
    throw new HttpsError('invalid-argument', 'Repartidor, fecha o tipo de movimiento inválido.');
  }
  const quantities = {}, emptyQuantities = {};
  Object.entries(data.quantities || {}).forEach(([key, value]) => { quantities[key] = qty(value, `cantidad de ${key}`); });
  Object.entries(data.emptyQuantities || {}).forEach(([key, value]) => { emptyQuantities[key] = qty(value, `envases vacíos de ${key}`); });
  if (!Object.values(quantities).some(Boolean) && !Object.values(emptyQuantities).some(Boolean) && data.final !== true) {
    throw new HttpsError('invalid-argument', 'Ingresa al menos una cantidad.');
  }
  if (date !== new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date())) {
    throw new HttpsError('failed-precondition', 'Solo se pueden registrar movimientos en la fecha actual.');
  }
  const companyRef = actor.companyRef;
  const eventsRef = operationalCollection(companyRef, 'dispatchEvents');
  const salesRef = operationalCollection(companyRef, 'sales');
  return db.runTransaction(async transaction => {
    const [targetSnap, stockSnap, existingSnap, eventsSnap, salesSnap] = await Promise.all([
      transaction.get(companyRef.collection('users').doc(userId)),
      transaction.get(stockStateRef(companyRef)),
      transaction.get(eventsRef.where('id', '==', eventId).limit(1)),
      transaction.get(eventsRef.where('ownerUid', '==', userId)),
      transaction.get(salesRef.where('ownerUid', '==', userId))
    ]);
    if (!targetSnap.exists || targetSnap.data().role !== 'repartidor') throw new HttpsError('not-found', 'El usuario seleccionado no es un repartidor.');
    if (targetSnap.data().sucursalId) throw new HttpsError('failed-precondition', 'Este repartidor tiene stock asignado a una sucursal. Sus movimientos se deben gestionar desde el módulo de sucursales.');
    if (!stockSnap.exists) throw new HttpsError('failed-precondition', 'No se encontró el inventario migrado.');
    if (existingSnap.docs.length) return { ok: true, duplicate: true, event: existingSnap.docs[0].data(), inventory: stockSnap.data().inventory || [] };
    const balance = driverBalanceFromDocs(eventsSnap.docs, salesSnap.docs, userId, date);
    if (balance.final) throw new HttpsError('failed-precondition', 'La jornada ya tiene un control final. No se permiten nuevos movimientos.');
    if (type === 'retorno') {
      for (const [key, amount] of Object.entries(quantities)) {
        if (amount > Number(balance.remaining[key] || 0)) throw new HttpsError('failed-precondition', `No puede retornar ${amount} de ${key}: figuran ${Number(balance.remaining[key] || 0)} disponibles.`);
      }
    }
    const pending = type === 'retorno' ? Object.entries(balance.remaining).filter(([key, value]) => Number(value) - Number(quantities[key] || 0) > 0) : [];
    if (data.final === true && pending.length && !cleanText(data.observaciones, 500)) {
      throw new HttpsError('failed-precondition', 'Hay mercadería pendiente de conciliar. Agrega una observación antes del control final.');
    }
    const state = stockSnap.data();
    const deltas = Object.fromEntries(Object.entries(quantities).filter(([, value]) => value > 0).map(([key, value]) => [key, type === 'carga' ? -value : value]));
    const inventory = inventoryWithChanges(state.inventory || BASE_INVENTORY, deltas);
    const now = new Date().toISOString();
    const event = {
      id: eventId, userId, fecha: date, fechaHora: now, tipo, quantities, emptyQuantities,
      final: type === 'retorno' && data.final === true,
      observaciones: cleanText(data.observaciones, 500), codigos: cleanText(data.codigos, 240),
      bultos: Number(data.bultos || 0), ownerUid: userId, ownerRole: 'repartidor',
      operationalRecordId: safeRecordDocId('dispatchEvents', eventId), createdBy: actor.uid, createdAt: now
    };
    transaction.set(stockStateRef(companyRef), { ...state, inventory, updatedAt: SERVER_TIME() }, { merge: true });
    transaction.create(eventsRef.doc(safeRecordDocId('dispatchEvents', eventId)), event);
    const movementId = stableDocId('dispatch', eventId);
    transaction.create(stockMovementRef(companyRef, movementId), movementRecord({
      id: movementId, tipo: type === 'carga' ? 'carga_reparto' : 'retorno_reparto',
      referencia: eventId, descripcion: `${type} de ${targetSnap.data().nombre || 'repartidor'}`,
      quantities: deltas, actor
    }));
    return { ok: true, duplicate: false, event, inventory };
  });
});

module.exports = {
  migrateLegacyStockControl: exports.migrateLegacyStockControl,
  recordOperationalSale: exports.recordOperationalSale,
  cancelOperationalSale: exports.cancelOperationalSale,
  adjustCentralInventory: exports.adjustCentralInventory,
  createInventoryProduct: exports.createInventoryProduct,
  recordProduction: exports.recordProduction,
  setBranchOpeningStock: exports.setBranchOpeningStock,
  createBranchTransfer: exports.createBranchTransfer,
  receiveBranchTransfer: exports.receiveBranchTransfer,
  recordDispatchEvent: exports.recordDispatchEvent
};
