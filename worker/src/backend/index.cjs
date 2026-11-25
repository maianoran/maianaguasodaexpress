const admin = require('../compat/firebase-admin.cjs');
const { FieldValue } = require('../compat/firestore.cjs');
const crypto = require('crypto');
const { onCall, HttpsError } = require('../compat/https.cjs');
const { onSchedule } = require('../compat/scheduler.cjs');
const { setGlobalOptions } = require('../compat/functions.cjs');

admin.initializeApp();
setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

const db = admin.firestore();
const AUTH_DOMAIN = 'login.aguasoda.app';
const SERVER_TIME = () => FieldValue.serverTimestamp();

function requireAuth(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  return request.auth;
}

function requireSuperAdmin(request) {
  const auth = requireAuth(request);
  if (auth.token.superAdmin !== true) {
    throw new HttpsError('permission-denied', 'Esta operación es exclusiva del administrador general.');
  }
  return auth;
}

function normalizeUsername(value) {
  const username = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,29}$/.test(username)) {
    throw new HttpsError('invalid-argument', 'El usuario debe tener entre 3 y 30 caracteres y usar letras, números, punto, guion o guion bajo.');
  }
  return username;
}

function loginEmail(username) {
  return `${username}@${AUTH_DOMAIN}`;
}

function cleanText(value, max = 120) {
  return String(value || '').trim().slice(0, max);
}

function cleanDate(value) {
  const date = String(value || '').trim();
  if (!date) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new HttpsError('invalid-argument', 'La fecha debe tener formato AAAA-MM-DD.');
  }
  return date;
}

// SUBSCRIPTION_PATCH_V1: fechas, prueba, gracia y acceso.
const ARGENTINA_TZ = 'America/Argentina/Buenos_Aires';
const DAY_MS = 24 * 60 * 60 * 1000;

function argentinaDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ARGENTINA_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}

function addDaysToDate(dateString, days) {
  const [year, month, day] = dateString.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function addMonthsToDate(dateString, months) {
  const [year, month, day] = dateString.split('-').map(Number);
  const monthIndex = month - 1 + months;
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

function argentinaEndOfDay(dateString) {
  return admin.firestore.Timestamp.fromDate(new Date(`${dateString}T23:59:59.999-03:00`));
}

function companyHasAccess(company, now = new Date()) {
  if (!company || company.status !== 'active' || !company.accessUntil) return false;
  const until = typeof company.accessUntil.toDate === 'function'
    ? company.accessUntil.toDate()
    : new Date(company.accessUntil);
  return !Number.isNaN(until.getTime()) && until.getTime() > now.getTime();
}

async function reserveUsername(username, extra = {}) {
  const ref = db.collection('usernameIndex').doc(username);
  await db.runTransaction(async transaction => {
    const existing = await transaction.get(ref);
    if (existing.exists) throw new HttpsError('already-exists', 'Ese nombre de usuario ya está registrado.');
    transaction.create(ref, { username, status: 'provisioning', createdAt: SERVER_TIME(), ...extra });
  });
  return ref;
}

async function releaseUsername(ref) {
  try { await ref.delete(); } catch (error) { console.error('No se pudo liberar el usuario reservado:', error); }
}

function profileData(uid, data, role, username) {
  return {
    id: uid,
    username,
    nombre: cleanText(data.nombre, 80),
    apellido: cleanText(data.apellido, 80),
    dni: cleanText(data.dni, 30),
    email: cleanText(data.email, 160),
    celular: cleanText(data.celular, 40),
    role,
    localidad: cleanText(data.localidad, 100),
    sucursalId: cleanText(data.sucursalId, 100),
    permisosInternos: [],
    createdAt: SERVER_TIME(),
    updatedAt: new Date().toISOString()
  };
}

exports.createCompanyWithAdmin = onCall(async request => {
  requireSuperAdmin(request);
  const data = request.data || {};
  const name = cleanText(data.name, 120);
  const username = normalizeUsername(data.username);
  const password = String(data.password || '');
  const adminName = cleanText(data.adminName, 80);
  if (!name || !adminName) throw new HttpsError('invalid-argument', 'Falta el nombre de la empresa o del administrador.');
  if (password.length < 8) throw new HttpsError('invalid-argument', 'La contraseña inicial debe tener al menos 8 caracteres.');

  const companyRef = db.collection('companies').doc();
  const usernameRef = await reserveUsername(username, { companyId: companyRef.id, role: 'admin' });
  let authUser = null;
  try {
    authUser = await admin.auth().createUser({
      email: loginEmail(username),
      password,
      displayName: `${adminName} ${cleanText(data.adminLastName, 80)}`.trim(),
      disabled: false
    });
    await admin.auth().setCustomUserClaims(authUser.uid, {
      companyId: companyRef.id,
      role: 'admin',
      username
    });

    const trialStartedAt = new Date();
    const trialEndDate = addDaysToDate(argentinaDate(trialStartedAt), 7);
    const graceEndDate = addDaysToDate(trialEndDate, 7);
    const trialEndsAt = argentinaEndOfDay(trialEndDate).toDate();
    const graceEndsAt = argentinaEndOfDay(graceEndDate).toDate();

    const company = {
      id: companyRef.id,
      name,
      slug: cleanText(data.slug, 60).toLowerCase().replace(/[^a-z0-9-]/g, '-') || name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
      status: 'active',
      suspensionReason: '',
      suspensionType: '',
      monthlyFee: Math.max(0, Number(data.monthlyFee || 0)),
      trialStartedAt: admin.firestore.Timestamp.fromDate(trialStartedAt),
      trialEndsAt: admin.firestore.Timestamp.fromDate(trialEndsAt),
      trialEndDate,
      billingDueDate: trialEndDate,
      graceUntilDate: graceEndDate,
      accessUntil: admin.firestore.Timestamp.fromDate(graceEndsAt),
      subscriptionStatus: 'trial',
      lastPaymentDate: '',
      lastPaymentAmount: 0,
      lastPaymentMonths: 0,
      autoSuspend: true,
      createdAt: SERVER_TIME(),
      updatedAt: SERVER_TIME(),
      createdBy: request.auth.uid
    };
    const profile = profileData(authUser.uid, data, 'admin', username);
    const batch = db.batch();
    batch.set(companyRef, company);
    batch.set(companyRef.collection('users').doc(authUser.uid), profile);
    batch.set(usernameRef, { username, uid: authUser.uid, companyId: companyRef.id, role: 'admin', createdAt: SERVER_TIME() });
    await batch.commit();
    return { companyId: companyRef.id, uid: authUser.uid, username };
  } catch (error) {
    if (authUser?.uid) {
      try { await admin.auth().deleteUser(authUser.uid); } catch (cleanupError) { console.error(cleanupError); }
    }
    await releaseUsername(usernameRef);
    if (error instanceof HttpsError) throw error;
    console.error(error);
    throw new HttpsError('internal', 'No se pudo crear la empresa y su administrador inicial.');
  }
});

exports.createTenantUser = onCall(async request => {
  const auth = requireAuth(request);
  const data = request.data || {};
  const isSuperAdmin = auth.token.superAdmin === true;
  const callerCompanyId = String(auth.token.companyId || '');
  if (!isSuperAdmin && auth.token.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Solo un administrador puede crear usuarios.');
  }
  const companyId = isSuperAdmin ? cleanText(data.companyId, 120) : callerCompanyId;
  if (!companyId || (!isSuperAdmin && data.companyId && data.companyId !== callerCompanyId)) {
    throw new HttpsError('permission-denied', 'No puedes crear usuarios en otra empresa.');
  }
  const companySnap = await db.collection('companies').doc(companyId).get();
  if (!companySnap.exists) throw new HttpsError('not-found', 'La empresa no existe.');
  if (!companyHasAccess(companySnap.data()) && !isSuperAdmin) {
    throw new HttpsError('failed-precondition', 'La empresa está suspendida.');
  }

  const username = normalizeUsername(data.username);
  const password = String(data.password || '');
  if (password.length < 8) throw new HttpsError('invalid-argument', 'La contraseña debe tener al menos 8 caracteres.');
  const requestedRole = String(data.role || 'repartidor');
  const allowedRoles = isSuperAdmin ? ['admin', 'interno', 'repartidor'] : ['interno', 'repartidor'];
  if (!allowedRoles.includes(requestedRole)) throw new HttpsError('invalid-argument', 'Tipo de usuario no permitido.');

  const usernameRef = await reserveUsername(username, { companyId, role: requestedRole });
  let authUser = null;
  try {
    authUser = await admin.auth().createUser({
      email: loginEmail(username), password,
      displayName: `${cleanText(data.nombre,80)} ${cleanText(data.apellido,80)}`.trim(), disabled: false
    });
    await admin.auth().setCustomUserClaims(authUser.uid, { companyId, role: requestedRole, username });
    const profile = profileData(authUser.uid, data, requestedRole, username);
    const batch = db.batch();
    batch.set(db.collection('companies').doc(companyId).collection('users').doc(authUser.uid), profile);
    batch.set(usernameRef, { username, uid: authUser.uid, companyId, role: requestedRole, createdAt: SERVER_TIME() });
    await batch.commit();
    return { uid: authUser.uid, profile: { id: authUser.uid, username, role: requestedRole, nombre: profile.nombre, apellido: profile.apellido, localidad: profile.localidad, sucursalId: profile.sucursalId } };
  } catch (error) {
    if (authUser?.uid) {
      try { await admin.auth().deleteUser(authUser.uid); } catch (cleanupError) { console.error(cleanupError); }
    }
    await releaseUsername(usernameRef);
    if (error instanceof HttpsError) throw error;
    console.error(error);
    throw new HttpsError('internal', 'No se pudo crear el usuario.');
  }
});

// MIGRATION_V3: copia registros operativos y asignaciones internas a documentos individuales.
// La fuente legacy nunca se modifica ni se elimina. Ejecutar primero con dryRun=true.
exports.migrateLegacyOperationalRecords = onCall(async request => {
  const auth = requireAuth(request);
  const data = request.data || {};
  const isSuperAdmin = auth.token.superAdmin === true;
  const callerCompanyId = String(auth.token.companyId || '');
  const companyId = isSuperAdmin ? cleanText(data.companyId, 120) : callerCompanyId;

  if (!isSuperAdmin && auth.token.role !== 'admin') {
    throw new HttpsError('permission-denied', 'Solo un administrador puede preparar la migración.');
  }
  if (!companyId || (!isSuperAdmin && data.companyId && data.companyId !== callerCompanyId)) {
    throw new HttpsError('permission-denied', 'No puedes migrar datos de otra empresa.');
  }

  const companyRef = db.collection('companies').doc(companyId);
  const companySnap = await companyRef.get();
  if (!companySnap.exists) throw new HttpsError('not-found', 'La empresa no existe.');
  if (!isSuperAdmin && !companyHasAccess(companySnap.data())) {
    throw new HttpsError('failed-precondition', 'La empresa no tiene acceso vigente.');
  }

  // Se migran solo conjuntos cuyo propietario puede verificarse contra el perfil de empresa.
  // Los datos compartidos/administrativos (stock general, facturación, vehículos, etc.)
  // permanecen en su almacenamiento actual y no se exponen a repartidores ni internos.
  const datasetPolicy = {
    clients:              { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','repartidorAsignadoId','driverId'] },
    routes:               { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','driverId'] },
    sales:                { role: 'repartidor', ownerFields: ['repartidorAsignadoId','repartidorId','assignedUserId','driverId','userId'] },
    dispatchEvents:       { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','repartidorAsignadoId','driverId'] },
    visitasSinCompra:     { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','driverId'] },
    shifts:               { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','driverId'] },
    expenses:             { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','driverId'] },
    gpsHistory:           { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','driverId'] },
    gpsLocations:         { role: 'repartidor', ownerFields: ['userId','repartidorId','assignedUserId','driverId'], objectKeyIsOwner: true },
    internalTaskPlans:    { role: 'interno', ownerFields: ['userId','assignedUserId','asignadoA'] },
    internalTaskShifts:   { role: 'interno', ownerFields: ['userId','assignedUserId','asignadoA'] },
    productionLogs:       { role: 'interno', ownerFields: ['userId','assignedUserId','asignadoA'] },
    repairTickets:        { role: 'interno', ownerFields: ['asignadoA','assignedUserId','userId'] }
  };
  const allowedDatasets = Object.keys(datasetPolicy);
  const requested = Array.isArray(data.datasets) && data.datasets.length
    ? [...new Set(data.datasets.map(value => String(value)))]
    : allowedDatasets;
  if (requested.some(key => !allowedDatasets.includes(key))) {
    throw new HttpsError('invalid-argument', `Conjunto no permitido. Opciones: ${allowedDatasets.join(', ')}.`);
  }

  const usersSnap = await companyRef.collection('users').get();
  const usersById = new Map(usersSnap.docs.map(doc => [doc.id, { id: doc.id, ...doc.data() }]));
  const migrationControlRef = companyRef.collection('migrationControl').doc('operationalRecordsV3');
  const previousControlSnap = await migrationControlRef.get();
  const previouslyMigrated = previousControlSnap.exists && Array.isArray(previousControlSnap.data().datasets)
    ? previousControlSnap.data().datasets : [];
  const previousSummary = previousControlSnap.exists && previousControlSnap.data().summary
    ? previousControlSnap.data().summary : {};
  const dryRun = data.dryRun !== false;
  const confirmed = data.confirm === 'MIGRATE_OPERATIONAL_RECORDS_V3';
  if (!dryRun && !confirmed) {
    throw new HttpsError('failed-precondition', 'Falta confirm:MIGRATE_OPERATIONAL_RECORDS_V3 para escribir.');
  }

  const normalizeForHash = value => {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    if (value && typeof value.toDate === 'function') return value.toDate().toISOString();
    if (Array.isArray(value)) return value.map(normalizeForHash);
    if (value && typeof value === 'object') {
      const normalized = {};
      Object.keys(value).sort().forEach(key => {
        if (value[key] !== undefined) normalized[key] = normalizeForHash(value[key]);
      });
      return normalized;
    }
    if (typeof value === 'bigint') return String(value);
    return value;
  };
  const stableSerialize = value => JSON.stringify(normalizeForHash(value));
  const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
  const summary = {};
  if (!dryRun) {
    await migrationControlRef.set({
      version:3, status:'in_progress', startedAt:SERVER_TIME(), startedBy:auth.uid,
      datasets:previouslyMigrated, sourcePreserved:true
    }, { merge:true });
  }

  for (const dataset of requested) {
    const policy = datasetPolicy[dataset];
    const legacyRef = companyRef.collection('appData').doc(dataset);
    const metaSnap = await legacyRef.get();
    if (!metaSnap.exists) {
      summary[dataset] = { sourceExists:false, total:0, assigned:0, unassigned:0, generatedIds:0, duplicateIds:0, quarantined:0, written:0 };
      continue;
    }

    const kind = metaSnap.data().kind || 'array';
    const chunksSnap = await legacyRef.collection('chunks').orderBy('index').get();
    const records = [];
    chunksSnap.docs.forEach(chunkDoc => {
      const chunk = chunkDoc.data();
      if (kind === 'array' && Array.isArray(chunk.items)) {
        chunk.items.forEach((record, itemIndex) => records.push({ record, sourceChunkId:chunkDoc.id, sourceItemIndex:itemIndex, sourceRecordKey:null }));
      } else if (kind === 'object' && Array.isArray(chunk.entries)) {
        chunk.entries.forEach(([key, record], itemIndex) => records.push({ record, sourceChunkId:chunkDoc.id, sourceItemIndex:itemIndex, sourceRecordKey:String(key) }));
      }
    });

    let assigned = 0, unassigned = 0, generatedIds = 0, duplicateIds = 0, quarantined = 0;
    const planned = [];
    const explicitIdCounts = new Map();
    const generatedFingerprintCounts = new Map();

    for (const entry of records) {
      const record = entry.record;
      const isObjectRecord = record !== null && typeof record === 'object' && !Array.isArray(record);
      const originalId = isObjectRecord && record.id !== undefined && record.id !== null
        ? String(record.id).trim()
        : (entry.sourceRecordKey || '');
      let sourceId = originalId;
      let migrationGeneratedId = false;
      if (!sourceId) {
        const fingerprint = sha256(`${dataset}\u0000${stableSerialize(record)}`);
        const occurrence = (generatedFingerprintCounts.get(fingerprint) || 0) + 1;
        generatedFingerprintCounts.set(fingerprint, occurrence);
        sourceId = `legacy_${fingerprint}_${occurrence}`;
        migrationGeneratedId = true;
        generatedIds++;
      }

      const identityKey = originalId ? `id:${originalId}` : `generated:${sourceId}`;
      const duplicateOrdinal = (explicitIdCounts.get(identityKey) || 0) + 1;
      explicitIdCounts.set(identityKey, duplicateOrdinal);
      if (originalId && duplicateOrdinal > 1) duplicateIds++;

      let sourceOwnerId = '';
      let ownerProfile = null;
      if (isObjectRecord) {
        for (const field of policy.ownerFields) {
          if (record[field] === undefined || record[field] === null || !String(record[field]).trim()) continue;
          const candidate = cleanText(record[field], 150);
          if (!sourceOwnerId) sourceOwnerId = candidate;
          const candidateProfile = usersById.get(candidate);
          if (candidateProfile && candidateProfile.role === policy.role) {
            sourceOwnerId = candidate;
            ownerProfile = candidateProfile;
            break;
          }
        }
      }
      if (!sourceOwnerId && policy.objectKeyIsOwner && entry.sourceRecordKey) {
        sourceOwnerId = cleanText(entry.sourceRecordKey, 150);
        const candidateProfile = usersById.get(sourceOwnerId);
        if (candidateProfile && candidateProfile.role === policy.role) ownerProfile = candidateProfile;
      }
      const assignedUid = ownerProfile ? ownerProfile.id : '';
      if (assignedUid) assigned++; else unassigned++;

      const safeDocId = sha256(`${dataset}\u0000${sourceId}\u0000${duplicateOrdinal}`);
      const migrationQuarantined = !isObjectRecord;
      if (migrationQuarantined) quarantined++;
      const recordData = isObjectRecord
        ? { ...record }
        : { id:sourceId, legacyValueJson:stableSerialize(record), migrationQuarantined:true, migrationIssue:'non-object-record' };

      const accessFields = policy.role === 'repartidor'
        ? { ownerUid:assignedUid || null, ownerRole:assignedUid ? 'repartidor' : null }
        : { assignedUid:assignedUid || null, assignedRole:assignedUid ? 'interno' : null };
      planned.push({
        ref:companyRef.collection('operationalRecords').doc(dataset).collection('items').doc(safeDocId),
        data:{
          ...recordData, ...accessFields,
          id:originalId || sourceId,
          sourceId, sourceRecordId:originalId || null,
          operationalRecordId:safeDocId,
          sourceOwnerId:sourceOwnerId || null,
          sourceChunkId:entry.sourceChunkId,
          sourceItemIndex:entry.sourceItemIndex,
          sourceRecordKey:entry.sourceRecordKey,
          migrationGeneratedId,
          migrationDuplicateOrdinal:duplicateOrdinal,
          migrationQuarantined,
          migrationVersion:3,
          migratedAt:SERVER_TIME()
        }
      });
    }

    let written = 0;
    if (!dryRun) {
      for (let i = 0; i < planned.length; i += 400) {
        const batch = db.batch();
        const slice = planned.slice(i, i + 400);
        slice.forEach(item => batch.set(item.ref, item.data, { merge:true }));
        await batch.commit();
        written += slice.length;
      }
    }
    summary[dataset] = { sourceExists:true, kind, total:records.length, assigned, unassigned, generatedIds, duplicateIds, quarantined, written };
  }

  if (!dryRun) {
    const completedDatasets = [...new Set([...previouslyMigrated, ...requested])];
    await migrationControlRef.set({
      version:3, status:'complete', datasets:completedDatasets, summary:{ ...previousSummary, ...summary },
      idStrategy:'sha256-stable-source-and-occurrence',
      completedAt:SERVER_TIME(), completedBy:auth.uid, sourcePreserved:true
    }, { merge:true });
  }

  return {
    ok:true, dryRun, companyId, datasets:requested, summary, sourcePreserved:true,
    migrationInProgress:dryRun && previousControlSnap.exists && previousControlSnap.data().status === 'in_progress',
    nextStep:dryRun
      ? 'Revisa los conteos y asignaciones por rol. Para copiar, confirma con dryRun:false y confirm:MIGRATE_OPERATIONAL_RECORDS_V3.'
      : 'Copia completada. El origen legacy permanece intacto. No cierres sus reglas hasta adaptar y probar el frontend.'
  };
});

exports.recordCompanyPayment = onCall(async request => {
  const auth = requireSuperAdmin(request);
  const data = request.data || {};
  const companyId = cleanText(data.companyId, 120);
  const amount = Number(data.amount);
  const monthsPaid = Number(data.monthsPaid);
  const today = argentinaDate(new Date());
  const paymentDate = cleanDate(data.paymentDate) || today;
  const paymentMethod = cleanText(data.paymentMethod, 50);
  const note = cleanText(data.note, 500);

  if (!companyId) throw new HttpsError('invalid-argument', 'Falta la empresa.');
  if (!Number.isFinite(amount) || amount <= 0) throw new HttpsError('invalid-argument', 'El importe del pago debe ser mayor que cero.');
  if (!Number.isInteger(monthsPaid) || monthsPaid < 1 || monthsPaid > 24) {
    throw new HttpsError('invalid-argument', 'Los meses abonados deben ser un número entero entre 1 y 24.');
  }
  if (paymentDate > today) throw new HttpsError('invalid-argument', 'La fecha del pago no puede estar en el futuro.');

  const companyRef = db.collection('companies').doc(companyId);
  const paymentRef = companyRef.collection('payments').doc();
  let response;
  await db.runTransaction(async transaction => {
    const snap = await transaction.get(companyRef);
    if (!snap.exists) throw new HttpsError('not-found', 'La empresa no existe.');
    const company = snap.data();
    if (company.status === 'archived') throw new HttpsError('failed-precondition', 'No se pueden registrar pagos para una empresa archivada.');

    const previousDueDate = cleanDate(company.billingDueDate) || today;
    // Si paga antes del vencimiento, conserva el tiempo restante. Si paga tarde, el nuevo período empieza hoy.
    const baseDate = previousDueDate > today ? previousDueDate : today;
    const newDueDate = addMonthsToDate(baseDate, monthsPaid);
    const graceUntilDate = addDaysToDate(newDueDate, 7);
    const wasBillingSuspended = company.status === 'suspended' && company.suspensionType === 'billing';
    const nextStatus = wasBillingSuspended ? 'active' : company.status;

    transaction.create(paymentRef, {
      id: paymentRef.id,
      companyId,
      amount,
      paymentDate,
      monthsPaid,
      previousDueDate: company.billingDueDate || '',
      newDueDate,
      monthlyFeeAtPayment: Number(company.monthlyFee || 0),
      paymentMethod,
      note,
      recordedBy: auth.uid,
      recordedByName: cleanText(auth.token.name || auth.token.email || auth.uid, 160),
      reactivatedCompany: wasBillingSuspended,
      createdAt: SERVER_TIME()
    });

    transaction.update(companyRef, {
      billingDueDate: newDueDate,
      graceUntilDate,
      accessUntil: argentinaEndOfDay(graceUntilDate),
      subscriptionStatus: 'active',
      lastPaymentDate: paymentDate,
      lastPaymentAmount: amount,
      lastPaymentMonths: monthsPaid,
      paymentCount: FieldValue.increment(1),
      status: nextStatus,
      suspensionReason: wasBillingSuspended ? '' : (company.suspensionReason || ''),
      suspensionType: wasBillingSuspended ? '' : (company.suspensionType || ''),
      statusChangedAt: wasBillingSuspended ? SERVER_TIME() : (company.statusChangedAt || null),
      updatedAt: SERVER_TIME()
    });
    response = { paymentId: paymentRef.id, newDueDate, graceUntilDate, reactivated: wasBillingSuspended, status: nextStatus };
  });
  return response;
});

// El historial se consulta solo desde el callable reservado al superadministrador.
exports.listCompanyPayments = onCall(async request => {
  requireSuperAdmin(request);
  const companyId = cleanText((request.data || {}).companyId, 120);
  if (!companyId) throw new HttpsError('invalid-argument', 'Falta la empresa.');
  const companySnap = await db.collection('companies').doc(companyId).get();
  if (!companySnap.exists) throw new HttpsError('not-found', 'La empresa no existe.');
  const snapshot = await db.collection('companies').doc(companyId).collection('payments')
    .orderBy('createdAt', 'desc').limit(100).get();
  const payments = snapshot.docs.map(doc => {
    const payment = doc.data();
    return {
      id: doc.id,
      amount: Number(payment.amount || 0),
      paymentDate: payment.paymentDate || '',
      monthsPaid: Number(payment.monthsPaid || 0),
      previousDueDate: payment.previousDueDate || '',
      newDueDate: payment.newDueDate || '',
      monthlyFeeAtPayment: Number(payment.monthlyFeeAtPayment || 0),
      paymentMethod: payment.paymentMethod || '',
      note: payment.note || '',
      recordedByName: payment.recordedByName || '',
      reactivatedCompany: payment.reactivatedCompany === true
    };
  });
  return { payments };
});

exports.postCompanyAnnouncement = onCall(async request => {
  requireSuperAdmin(request);
  const data = request.data || {};
  const title = cleanText(data.title, 120) || 'Información de la plataforma';
  const message = cleanText(data.message, 3000);
  if (!message) throw new HttpsError('invalid-argument', 'Escribe el contenido del comunicado.');
  const target = cleanText(data.target, 120) || 'all';
  let companies;
  if (target === 'all') {
    const snapshot = await db.collection('companies').get();
    companies = snapshot.docs;
  } else {
    const company = await db.collection('companies').doc(target).get();
    if (!company.exists) throw new HttpsError('not-found', 'La empresa seleccionada no existe.');
    companies = [company];
  }
  const announcementId = db.collection('_announcementIds').doc().id;
  for (let i = 0; i < companies.length; i += 400) {
    const batch = db.batch();
    companies.slice(i, i + 400).forEach(company => {
      const ref = company.ref.collection('announcements').doc(announcementId);
      batch.set(ref, { title, message, createdAt: SERVER_TIME(), createdBy: request.auth.uid, audience: target });
    });
    await batch.commit();
  }
  return { ok: true, count: companies.length };
});

// SUBSCRIPTION_PATCH_V1: actualiza gracia y suspende al finalizar los 7 días adicionales.
exports.suspendOverdueCompanies = onSchedule({ schedule: 'every day 04:30', timeZone: ARGENTINA_TZ }, async () => {
  const now = new Date();
  const today = argentinaDate(now);
  const snapshot = await db.collection('companies').get();
  const updates = [];

  snapshot.docs.forEach(doc => {
    const company = doc.data();
    if (company.status !== 'active') return;

    let dueDate = '';
    try {
      dueDate = cleanDate(company.billingDueDate);
    } catch (_) {}

    if (!dueDate) {
      updates.push({
        ref: doc.ref,
        data: {
          status: 'suspended',
          subscriptionStatus: 'suspended',
          suspensionType: 'billing',
          suspensionReason: 'No existe una fecha de vencimiento válida. Registra un pago para establecer un nuevo período.',
          statusChangedAt: SERVER_TIME(),
          updatedAt: SERVER_TIME()
        }
      });
      return;
    }

    let graceUntilDate = '';
    try {
      graceUntilDate = cleanDate(company.graceUntilDate);
    } catch (_) {}

    graceUntilDate = graceUntilDate || addDaysToDate(dueDate, 7);

    let accessUntil = null;

    if (company.accessUntil) {
      accessUntil = typeof company.accessUntil.toDate === 'function'
        ? company.accessUntil.toDate()
        : new Date(company.accessUntil);
    } else {
      accessUntil = argentinaEndOfDay(graceUntilDate).toDate();
    }

    if (!accessUntil || Number.isNaN(accessUntil.getTime())) {
      updates.push({
        ref: doc.ref,
        data: {
          status: 'suspended',
          subscriptionStatus: 'suspended',
          suspensionType: 'billing',
          suspensionReason: 'La fecha de acceso no es válida. Registra un pago para restablecer la suscripción.',
          statusChangedAt: SERVER_TIME(),
          updatedAt: SERVER_TIME()
        }
      });
      return;
    }

    const patch = {};

    // Completar fechas faltantes de registros antiguos.
    if (!company.accessUntil) {
      patch.accessUntil = argentinaEndOfDay(graceUntilDate);
    }

    if (!company.graceUntilDate) {
      patch.graceUntilDate = graceUntilDate;
    }

    const trialEndsAt = company.trialEndsAt
      ? (typeof company.trialEndsAt.toDate === 'function'
          ? company.trialEndsAt.toDate()
          : new Date(company.trialEndsAt))
      : null;

    const trialExpired = company.subscriptionStatus === 'trial'
      && trialEndsAt
      && !Number.isNaN(trialEndsAt.getTime())
      && now >= trialEndsAt;

    const dueDatePassed = today > dueDate;
    const graceStarted = Boolean(trialExpired || dueDatePassed);
    const accessExpired = now >= accessUntil;

    if (accessExpired) {
      Object.assign(patch, {
        status: 'suspended',
        subscriptionStatus: 'suspended',
        suspensionType: 'billing',
        suspensionReason: 'Finalizó el período de gracia de 7 días sin registrar un pago.',
        statusChangedAt: SERVER_TIME()
      });
    } else if (graceStarted && company.subscriptionStatus !== 'grace') {
      patch.subscriptionStatus = 'grace';
    }

    if (Object.keys(patch).length) {
      patch.updatedAt = SERVER_TIME();
      updates.push({ ref: doc.ref, data: patch });
    }
  });

  for (let i = 0; i < updates.length; i += 400) {
    const batch = db.batch();
    updates.slice(i, i + 400).forEach(item => batch.update(item.ref, item.data));
    await batch.commit();
  }

  console.log(`Empresas actualizadas por estado de suscripción: ${updates.length}`);
});

// STOCK_CONTROL_V1: operaciones de inventario, ventas, producción y sucursales
// ejecutadas en el servidor mediante transacciones Firestore.
Object.assign(exports, require('./stock-control.cjs'));
Object.assign(exports, require('./admin-management.cjs'));
