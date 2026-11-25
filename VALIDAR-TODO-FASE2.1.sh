#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

echo "===== 1/3 VALIDACION GENERAL ====="
bash VALIDAR-FASE2.1.sh

echo "===== 2/3 INSTALAR DEPENDENCIAS DE PRUEBA ====="
npm --prefix functions install --no-audit --no-fund
npm --prefix tests install --no-audit --no-fund

echo "===== 3/3 REGLAS Y CLOUD FUNCTIONS EN UNA SOLA SESION DE EMULADORES ====="
node --check tests/stock-control.emulator.test.cjs
firebase emulators:exec \
  --only auth,firestore,functions,pubsub \
  --project demo-agua-soda-express \
  "npm --prefix tests test && npm --prefix tests run test:functions"

echo "===== TODAS LAS VALIDACIONES FINALIZARON CORRECTAMENTE ====="
