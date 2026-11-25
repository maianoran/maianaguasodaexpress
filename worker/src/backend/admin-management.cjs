'use strict';

const admin = require('../compat/firebase-admin.cjs');
const { onCall, HttpsError } = require('../compat/https.cjs');
const { FieldValue } = require('../compat/firestore.cjs');

const db = admin.firestore();

function requireAuth(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  }
  return request.auth;
}

function requireSuperAdmin(request) {
  const auth = requireAuth(request);

  if (auth.token.superAdmin !== true) {
    throw new HttpsError(
      'permission-denied',
      'Operación exclusiva del administrador general.'
    );
  }

  return auth;
}

function cleanText(value, max = 160) {
  return String(value ?? '').trim().slice(0, max);
}

function validCompanyId(value) {
  const id = cleanText(value, 120);

  if (!id || id.includes('/')) {
    throw new HttpsError('invalid-argument', 'Empresa no válida.');
  }

  return id;
}

// Actualiza el estado de una empresa sin eliminar sus datos.

exports.setCompanyStatus = onCall(async request => {
  requireSuperAdmin(request);

  const companyId = validCompanyId(request.data?.companyId);
  const status = cleanText(request.data?.status, 20);
  const reason = cleanText(request.data?.reason, 500);

  if (!['active', 'suspended', 'archived'].includes(status)) {
    throw new HttpsError('invalid-argument', 'Estado no válido.');
  }

  const ref = db.collection('companies').doc(companyId);
  const now = new Date();

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      throw new HttpsError('not-found', 'Empresa inexistente.');
    }

    const company = snapshot.data();

    if (company.status === status) {
      throw new HttpsError(
        'failed-precondition',
        'La empresa ya tiene ese estado.'
      );
    }

    const patch = {
      status,
      statusChangedAt: FieldValue.serverTimestamp(),
      statusChangedBy: request.auth.uid,
      updatedAt: FieldValue.serverTimestamp()
    };

    const administrativeType =
      ['manual', 'administrative'].includes(company.suspensionType);

    if (status === 'suspended') {
      if (company.suspensionType === 'billing') {
        throw new HttpsError(
          'failed-precondition',
          'La empresa está suspendida por deuda. Debe regularizarse mediante un pago.'
        );
      }

      if (!administrativeType) {
        patch.subscriptionStatusBeforeAdministrativeChange =
          company.subscriptionStatus || 'active';
      }

      patch.suspensionType = 'manual';
      patch.suspensionReason = reason || 'Suspensión manual.';
      patch.subscriptionStatus = 'suspended';
    }

    if (status === 'archived') {
      if (company.suspensionType === 'billing') {
        throw new HttpsError(
          'failed-precondition',
          'Regulariza primero la deuda antes de archivar esta empresa.'
        );
      }

      if (!administrativeType) {
        patch.subscriptionStatusBeforeAdministrativeChange =
          company.subscriptionStatus || 'active';
      }

      patch.suspensionType = 'administrative';
      patch.suspensionReason = reason || 'Empresa archivada.';
      patch.subscriptionStatus = 'archived';
    }

    if (status === 'active') {
      if (company.suspensionType === 'billing') {
        throw new HttpsError(
          'failed-precondition',
          'Esta empresa debe reactivarse mediante el registro de un pago.'
        );
      }

      if (!administrativeType) {
        throw new HttpsError(
          'failed-precondition',
          'No se reconoce el origen de la suspensión. Requiere revisión.'
        );
      }

      let accessUntil = null;

      if (company.accessUntil) {
        accessUntil = typeof company.accessUntil.toDate === 'function'
          ? company.accessUntil.toDate()
          : new Date(company.accessUntil);
      }

      if (!accessUntil || Number.isNaN(accessUntil.getTime())) {
        throw new HttpsError(
          'failed-precondition',
          'No existe una fecha de acceso válida. Registra un pago.'
        );
      }

      if (now >= accessUntil) {
        throw new HttpsError(
          'failed-precondition',
          'El período de acceso ha vencido. Debe registrarse un pago.'
        );
      }

      const previousStatus =
        company.subscriptionStatusBeforeAdministrativeChange;

      if (!['trial', 'grace', 'active'].includes(previousStatus)) {
        throw new HttpsError(
          'failed-precondition',
          'No se puede recuperar el estado anterior de la suscripción. Requiere revisión.'
        );
      }

      patch.subscriptionStatus = previousStatus;
      patch.suspensionType = '';
      patch.suspensionReason = '';
      patch.subscriptionStatusBeforeAdministrativeChange =
        FieldValue.delete();
    }

    transaction.update(ref, patch);
  });

  return { ok: true, companyId, status };
});

// Actualiza únicamente la tarifa mensual.
exports.updateCompanyBilling = onCall(async request => {
  requireSuperAdmin(request);

  const companyId = validCompanyId(request.data?.companyId);
  const monthlyFee = Number(request.data?.monthlyFee);

  if (!Number.isFinite(monthlyFee) || monthlyFee < 0 || monthlyFee > 100000000) {
    throw new HttpsError('invalid-argument', 'Mensualidad no válida.');
  }

  const ref = db.collection('companies').doc(companyId);

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      throw new HttpsError('not-found', 'Empresa inexistente.');
    }

    transaction.update(ref, {
      monthlyFee,
      updatedAt: FieldValue.serverTimestamp(),
      billingUpdatedBy: request.auth.uid,
      billingUpdatedAt: FieldValue.serverTimestamp()
    });
  });

  return { ok: true, companyId, monthlyFee };
});

// Desactiva un usuario y conserva su historial operativo.

exports.deleteTenantUser = onCall(async request => {
  const auth = requireAuth(request);
  const data = request.data || {};

  const companyId = validCompanyId(data.companyId);
  const userId = cleanText(data.userId, 128);

  if (!userId || userId.includes('/')) {
    throw new HttpsError('invalid-argument', 'Usuario no válido.');
  }

  const isSuperAdmin = auth.token.superAdmin === true;
  const callerCompanyId = cleanText(auth.token.companyId, 120);

  if (!isSuperAdmin &&
      (auth.token.role !== 'admin' || callerCompanyId !== companyId)) {
    throw new HttpsError('permission-denied', 'No puedes administrar esta empresa.');
  }

  if (userId === auth.uid) {
    throw new HttpsError('failed-precondition', 'No puedes eliminar tu propia cuenta.');
  }

  const companyRef = db.collection('companies').doc(companyId);
  const userRef = companyRef.collection('users').doc(userId);

  let username = '';
  let role = '';

  // Primera fase: validar y marcar la baja como pendiente.
  await db.runTransaction(async transaction => {
    const [companySnapshot, userSnapshot] = await Promise.all([
      transaction.get(companyRef),
      transaction.get(userRef)
    ]);

    if (!companySnapshot.exists || !userSnapshot.exists) {
      throw new HttpsError('not-found', 'Empresa o usuario inexistente.');
    }

    const profile = userSnapshot.data();

    if (profile.role === 'superadmin' || profile.superAdmin === true) {
      throw new HttpsError('permission-denied', 'No puedes eliminar al administrador general.');
    }

    username = cleanText(profile.username, 30).toLowerCase();
    role = cleanText(profile.role, 30);

    if (!username) {
      throw new HttpsError('failed-precondition', 'El usuario no tiene un nombre registrado.');
    }

    if (role === 'admin') {
      const admins = await transaction.get(
        companyRef.collection('users').where('role', '==', 'admin')
      );

      if (admins.size <= 1) {
        throw new HttpsError(
          'failed-precondition',
          'No puedes eliminar al último administrador.'
        );
      }
    }

    transaction.update(userRef, {
      deactivationStatus: 'pending',
      deactivationRequestedAt: FieldValue.serverTimestamp(),
      deactivationRequestedBy: auth.uid
    });
  });

  // Segunda fase: bloquear el acceso en Authentication.
  try {
    await admin.auth().updateUser(userId, { disabled: true });
  } catch (error) {
    console.error('Error desactivando usuario:', error.code);

    // Revertir la marca pendiente si Authentication falla.
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(userRef);

      if (snapshot.exists &&
          snapshot.data().deactivationStatus === 'pending') {
        transaction.update(userRef, {
          deactivationStatus: FieldValue.delete(),
          deactivationRequestedAt: FieldValue.delete(),
          deactivationRequestedBy: FieldValue.delete()
        });
      }
    });

    throw new HttpsError(
      'internal',
      'No se pudo desactivar Authentication. El perfil permanece disponible.'
    );
  }

  // Tercera fase: retirar el perfil y conservar reservado el nombre.
  const indexRef = db.collection('usernameIndex').doc(username);

  await db.runTransaction(async transaction => {
    const [profileSnapshot, indexSnapshot] = await Promise.all([
      transaction.get(userRef),
      transaction.get(indexRef)
    ]);

    if (!profileSnapshot.exists ||
        profileSnapshot.data().deactivationStatus !== 'pending') {
      throw new HttpsError(
        'failed-precondition',
        'La baja está pendiente de revisión. La cuenta permanece bloqueada.'
      );
    }

    if (indexSnapshot.exists && indexSnapshot.data().uid !== userId) {
      throw new HttpsError(
        'already-exists',
        'El índice de usuario pertenece a otra cuenta.'
      );
    }

    transaction.delete(userRef);

    const disabledIndex = {
      username,
      uid: userId,
      companyId,
      role,
      status: 'disabled',
      disabledAt: FieldValue.serverTimestamp(),
      disabledBy: auth.uid
    };

    if (indexSnapshot.exists) {
      transaction.update(indexRef, disabledIndex);
    } else {
      transaction.create(indexRef, disabledIndex);
    }
  });

  return {
    ok: true,
    companyId,
    userId,
    disabled: true,
    usernameReserved: true,
    historicalRecordsPreserved: true
  };
});
