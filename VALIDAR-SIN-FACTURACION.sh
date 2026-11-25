#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
echo "===== INSTALACION DE DEPENDENCIAS DE PRUEBA ====="
npm ci --prefix tests
echo "===== VALIDACION ESTATICA WORKER ====="
node --check worker/src/index.js
find worker/src \( -name '*.js' -o -name '*.cjs' \) -print0 | xargs -0 -n1 node --check
echo "===== PRUEBAS DEL ADAPTADOR REST ====="
npm --prefix worker test
echo "===== VALIDACION FIRESTORE RULES ====="
firebase emulators:exec --project demo-agua-soda-express --only firestore "npm --prefix tests test"
echo "===== VALIDACION COMPLETADA ====="
