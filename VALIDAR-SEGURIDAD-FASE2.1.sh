#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ ! -f "$ROOT/firestore.rules" ]]; then
  echo "ERROR: coloca esta carpeta junto a firestore.rules en la raíz del paquete Fase 2.1."
  exit 1
fi
npm --prefix "$ROOT/tests" install --no-audit --no-fund
cd "$ROOT"
firebase emulators:exec \
  --only firestore \
  --project demo-agua-soda-express \
  "npm --prefix tests test"
