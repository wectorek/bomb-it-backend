#!/bin/bash
# Uruchamia serwer gry przy każdym starcie instancji, także po jej wyłączeniu i włączeniu.
# Raz na instancji, z katalogu repozytorium: bash scripts/install-service.sh

set -euo pipefail

dir=$(cd "$(dirname "$0")/.." && pwd)
node_bin=$(command -v node)
user_name=$(id -un)

if [[ -z "$node_bin" ]]; then
  echo "Nie znaleziono node. Zainstaluj Node 20 albo nowszy i uruchom skrypt jeszcze raz."
  exit 1
fi

sudo tee /etc/systemd/system/bomb-it.service >/dev/null <<EOF
[Unit]
Description=Bomb It game server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$user_name
WorkingDirectory=$dir
ExecStart=$node_bin server.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now bomb-it.service
sudo systemctl --no-pager --full status bomb-it.service
echo "Serwer wstanie sam po każdym włączeniu instancji. Nie uruchamiaj już npm start w osobnym oknie."
