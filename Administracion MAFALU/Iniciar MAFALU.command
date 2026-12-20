#!/bin/zsh
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")"
PORT=3840
URL="http://127.0.0.1:$PORT"

if ! lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "==============================================="
  echo "  Iniciando Administración MAFALU..."
  echo "  NO cierres esta ventana mientras uses la app"
  echo "  (podés minimizarla)."
  echo "==============================================="
  node server.js &
  SERVER_PID=$!
  for i in {1..20}; do
    if lsof -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
  open "$URL"
  wait $SERVER_PID
else
  echo "Administración MAFALU ya está corriendo en $URL"
  open "$URL"
fi
