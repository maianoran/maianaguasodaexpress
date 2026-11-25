#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

echo '===== VALIDAR JAVASCRIPT DE CLOUD FUNCTIONS ====='
npm --prefix functions run lint

echo '===== VALIDAR ARCHIVOS JSON ====='
node - <<'NODE'
const fs = require('fs');
for (const file of ['firebase.json', 'firestore.indexes.json', 'functions/package.json']) {
  JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log('OK:', file);
}
NODE

echo '===== COMPILAR REGLAS FIRESTORE CON EMULATOR ====='
firebase emulators:exec \
  --only firestore \
  --project demo-agua-soda-express \
  "echo 'Reglas e índices cargados por Firestore Emulator'"

echo '===== VALIDACION TERMINADA ====='
