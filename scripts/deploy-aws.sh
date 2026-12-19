#!/bin/bash
# Stawia serwer Bomb-it na EC2 po pushu na main.
# Elastic IP zostaje ten sam: nowa instancja przejmuje adres, stara znika dopiero
# gdy /health na Elastic IP odpowiada.

set -euo pipefail

REGION="${AWS_REGION:-eu-north-1}"
AMI_ID="${AWS_AMI_ID:-ami-07fc49651f62c2488}"
INSTANCE_TYPE="${AWS_INSTANCE_TYPE:-t3.micro}"
KEY_NAME="${AWS_KEY_NAME:-bomb-it-key}"
SUBNET_ID="${AWS_SUBNET_ID:-subnet-08bbc86400f426ac3}"
SG_ID="${AWS_SECURITY_GROUP_ID:-sg-07deb2d0405a30689}"
SHA="${GITHUB_SHA:-main}"
REPO_URL="${BOMB_IT_REPO_URL:-https://github.com/wectorek/bomb-it-backend.git}"
NAME_TAG="bomb-it"

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Brak polecenia: $1"
    exit 1
  fi
}

need aws
need curl

echo "Region $REGION, commit $SHA"

# Gracze i health check muszą wejść na 8787. Duplikat reguły AWS odrzuca — to OK.
aws ec2 authorize-security-group-ingress \
  --region "$REGION" \
  --group-id "$SG_ID" \
  --protocol tcp \
  --port 8787 \
  --cidr 0.0.0.0/0 >/dev/null 2>&1 || true

ALLOC_ID=$(aws ec2 describe-addresses \
  --region "$REGION" \
  --filters "Name=tag:Name,Values=$NAME_TAG" \
  --query 'Addresses[0].AllocationId' \
  --output text)

if [[ -z "$ALLOC_ID" || "$ALLOC_ID" == "None" ]]; then
  echo "Alokuję Elastic IP"
  ALLOC_ID=$(aws ec2 allocate-address \
    --region "$REGION" \
    --domain vpc \
    --query 'AllocationId' \
    --output text)
  aws ec2 create-tags \
    --region "$REGION" \
    --resources "$ALLOC_ID" \
    --tags "Key=Name,Value=$NAME_TAG"
fi

ELASTIC_IP=$(aws ec2 describe-addresses \
  --region "$REGION" \
  --allocation-ids "$ALLOC_ID" \
  --query 'Addresses[0].PublicIp' \
  --output text)

echo "Elastic IP: $ELASTIC_IP"

OLD_IDS=$(aws ec2 describe-instances \
  --region "$REGION" \
  --filters \
    "Name=tag:Name,Values=bomb-it,Bomb-it" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[].Instances[].InstanceId' \
  --output text)

USER_DATA_FILE=$(mktemp)
trap 'rm -f "$USER_DATA_FILE"' EXIT

cat > "$USER_DATA_FILE" << EOF
#!/bin/bash
set -euxo pipefail
exec > /var/log/bomb-it-boot.log 2>&1

if id ec2-user >/dev/null 2>&1; then
  APP_USER=ec2-user
elif id ubuntu >/dev/null 2>&1; then
  APP_USER=ubuntu
else
  APP_USER=root
fi
APP_HOME=\$(eval echo "~\$APP_USER")
APP_DIR="\$APP_HOME/bomb-it-backend"

if command -v dnf >/dev/null 2>&1; then
  PKG=dnf
elif command -v yum >/dev/null 2>&1; then
  PKG=yum
else
  PKG=apt-get
fi

if [[ "\$PKG" == "apt-get" ]]; then
  apt-get update -y
  apt-get install -y git
  if ! command -v curl >/dev/null 2>&1; then
    apt-get install -y curl
  fi
else
  # AL2023 ma curl-minimal. Pełny pakiet curl konflikuje z nim i wywala cały start.
  \$PKG install -y git
  if ! command -v curl >/dev/null 2>&1; then
    \$PKG install -y curl-minimal || \$PKG install -y curl --allowerasing
  fi
fi

install_node() {
  if [[ "\$PKG" == "apt-get" ]]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
    return
  fi
  for ver in 22 24 20; do
    if \$PKG install -y "nodejs\${ver}" "nodejs\${ver}-npm"; then
      return
    fi
  done
  curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
  \$PKG install -y nodejs
}

ensure_node_on_path() {
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    return
  fi
  for ver in 22 24 20; do
    if [[ -x "/usr/bin/node-\${ver}" ]]; then
      ln -sfn "/usr/bin/node-\${ver}" /usr/local/bin/node
      if [[ -x "/usr/bin/npm-\${ver}" ]]; then
        ln -sfn "/usr/bin/npm-\${ver}" /usr/local/bin/npm
      fi
      export PATH="/usr/local/bin:\$PATH"
      return
    fi
  done
}

install_node
ensure_node_on_path
hash -r
node -v
npm -v
NODE_MAJOR=\$(node -p "process.versions.node.split('.')[0]")
if [[ "\$NODE_MAJOR" -lt 20 ]]; then
  echo "Node \$NODE_MAJOR jest za stary, potrzeba 20+."
  exit 1
fi

rm -rf "\$APP_DIR"
sudo -u "\$APP_USER" git clone "$REPO_URL" "\$APP_DIR"
cd "\$APP_DIR"
sudo -u "\$APP_USER" git fetch --depth 1 origin "$SHA" || true
sudo -u "\$APP_USER" git checkout "$SHA" || sudo -u "\$APP_USER" git checkout main
sudo -u "\$APP_USER" npm install

NODE_BIN=\$(command -v node)
cat > /etc/systemd/system/bomb-it.service << UNIT
[Unit]
Description=Bomb It game server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=\$APP_USER
WorkingDirectory=\$APP_DIR
ExecStart=\$NODE_BIN server.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now bomb-it.service
EOF

echo "Uruchamiam nową instancję"
NEW_ID=$(aws ec2 run-instances \
  --region "$REGION" \
  --image-id "$AMI_ID" \
  --instance-type "$INSTANCE_TYPE" \
  --key-name "$KEY_NAME" \
  --network-interfaces "DeviceIndex=0,SubnetId=$SUBNET_ID,Groups=$SG_ID,AssociatePublicIpAddress=true,DeleteOnTermination=true" \
  --block-device-mappings "DeviceName=/dev/xvda,Ebs={VolumeSize=8,VolumeType=gp3,DeleteOnTermination=true}" \
  --user-data "file://$USER_DATA_FILE" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME_TAG},{Key=bomb-it-sha,Value=$SHA}]" \
  --count 1 \
  --query 'Instances[0].InstanceId' \
  --output text)

echo "Nowa instancja: $NEW_ID"
aws ec2 wait instance-running --region "$REGION" --instance-ids "$NEW_ID"

PUBLIC_IP=$(aws ec2 describe-instances \
  --region "$REGION" \
  --instance-ids "$NEW_ID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' \
  --output text)

echo "Tymczasowe IP: $PUBLIC_IP"

wait_health() {
  local host="$1"
  local attempt
  for attempt in $(seq 1 60); do
    if curl -fsS --max-time 4 "http://${host}:8787/health" | grep -q '"ok":true'; then
      echo "Health OK na ${host}"
      return 0
    fi
    echo "Czekam na serwer na ${host} (${attempt}/60)"
    sleep 5
  done
  echo "Serwer nie wstał na ${host}"
  return 1
}

if ! wait_health "$PUBLIC_IP"; then
  echo "Zostawiam poprzednie instancje. Log startu jest na nowej maszynie: /var/log/bomb-it-boot.log"
  exit 1
fi

aws ec2 associate-address \
  --region "$REGION" \
  --instance-id "$NEW_ID" \
  --allocation-id "$ALLOC_ID" \
  --allow-reassociation >/dev/null

echo "Elastic IP $ELASTIC_IP wskazuje na $NEW_ID"

if ! wait_health "$ELASTIC_IP"; then
  echo "Health na Elastic IP nie przeszedł. Stare instancje zostają."
  exit 1
fi

if [[ -n "${OLD_IDS// }" && "$OLD_IDS" != "None" ]]; then
  for old in $OLD_IDS; do
    if [[ "$old" != "$NEW_ID" ]]; then
      echo "Kończę poprzednią instancję $old"
      aws ec2 terminate-instances --region "$REGION" --instance-ids "$old" >/dev/null
    fi
  done
fi

echo "Gotowe. Frontend łączy się z $ELASTIC_IP:8787"
echo "ELASTIC_IP=$ELASTIC_IP"
