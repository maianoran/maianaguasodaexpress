#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if ! command -v firebase >/dev/null 2>&1; then
  echo "ERROR: Firebase CLI no está instalado o no está en PATH."
  echo "En Cloud Shell normalmente ya está disponible."
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js no está disponible."
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: se requiere Node.js 22 o superior para estas pruebas."
  exit 1
fi

echo "===== INSTALAR DEPENDENCIAS DE CLOUD FUNCTIONS ====="
npm --prefix functions install --no-audit --no-fund

echo "===== INSTALAR DEPENDENCIAS DE PRUEBAS ====="
npm --prefix tests install --no-audit --no-fund

echo "===== VALIDAR SINTAXIS ====="
npm --prefix functions run lint
node --check tests/stock-control.emulator.test.cjs

echo "===== EJECUTAR PRUEBAS DE CLOUD FUNCTIONS EN EMULADORES ====="
firebase emulators:exec \
  --only auth,firestore,functions,pubsub \
  --project demo-agua-soda-express \
  "npm --prefix tests run test:functions"

echo "===== PRUEBAS DE CLOUD FUNCTIONS FINALIZADAS ====="
