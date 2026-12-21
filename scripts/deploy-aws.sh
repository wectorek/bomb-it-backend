#!/bin/bash
set -euo pipefail

# VARIABLES
REGION="eu-north-1"
AMI_ID="ami-07fc49651f62c2488"
INSTANCE_TYPE="t3.micro"
KEY_NAME="bomb-it-key"
SUBNET_ID="subnet-08bbc86400f426ac3"
SG_ID="sg-07deb2d0405a30689"
SHA="$GITHUB_SHA"
REPO_URL="https://github.com/wectorek/bomb-it-backend.git"
NAME_TAG="bomb-it"
APP_USER="ec2-user"
APP_DIR="/home/ec2-user/bomb-it-backend"
PORT="8787"
HEALTH_ATTEMPTS=60
HEALTH_SLEEP=5

ALLOC_ID=$(aws ec2 describe-addresses \
  --region "$REGION" \
  --filters "Name=tag:Name,Values=$NAME_TAG" \
  --query 'Addresses[0].AllocationId' \
  --output text)

ELASTIC_IP=$(aws ec2 describe-addresses \
  --region "$REGION" \
  --allocation-ids "$ALLOC_ID" \
  --query 'Addresses[0].PublicIp' \
  --output text)

OLD_IDS=$(aws ec2 describe-instances \
  --region "$REGION" \
  --filters \
    "Name=tag:Name,Values=$NAME_TAG" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[].Instances[].InstanceId' \
  --output text)

USER_DATA=$(cat << EOF
#!/bin/bash
set -euxo pipefail
dnf install -y git nodejs22 nodejs22-npm
ln -sfn /usr/bin/node-22 /usr/local/bin/node
ln -sfn /usr/bin/npm-22 /usr/local/bin/npm
rm -rf "$APP_DIR"
sudo -u "$APP_USER" git clone "$REPO_URL" "$APP_DIR"
cd "$APP_DIR"
sudo -u "$APP_USER" git checkout "$SHA"
sudo -u "$APP_USER" /usr/local/bin/npm install
cat > /etc/systemd/system/bomb-it.service << UNIT
[Unit]
Description=Bomb It game server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=/usr/local/bin/node server.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now bomb-it.service
EOF
)

# CREATE AWS INSTANCE
NEW_ID=$(aws ec2 run-instances \
  --region "$REGION" \
  --image-id "$AMI_ID" \
  --instance-type "$INSTANCE_TYPE" \
  --key-name "$KEY_NAME" \
  --subnet-id "$SUBNET_ID" \
  --security-group-ids "$SG_ID" \
  --associate-public-ip-address \
  --user-data "$USER_DATA" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME_TAG}]" \
  --count 1 \
  --query 'Instances[0].InstanceId' \
  --output text)

# HEALTH
for attempt in $(seq 1 "$HEALTH_ATTEMPTS"); do
  PUBLIC_IP=$(aws ec2 describe-instances \
    --region "$REGION" \
    --instance-ids "$NEW_ID" \
    --query 'Reservations[0].Instances[0].PublicIpAddress' \
    --output text)
  if curl -fsS --max-time 4 "http://${PUBLIC_IP}:${PORT}/health" | grep -q '"ok":true'; then
    break
  fi
  if [[ "$attempt" -eq "$HEALTH_ATTEMPTS" ]]; then
    exit 1
  fi
  sleep "$HEALTH_SLEEP"
done

# ASSOCIATE ELASTIC IP
aws ec2 associate-address \
  --region "$REGION" \
  --instance-id "$NEW_ID" \
  --allocation-id "$ALLOC_ID" \
  --allow-reassociation >/dev/null

# HEALTH
for attempt in $(seq 1 "$HEALTH_ATTEMPTS"); do
  if curl -fsS --max-time 4 "http://${ELASTIC_IP}:${PORT}/health" | grep -q '"ok":true'; then
    break
  fi
  if [[ "$attempt" -eq "$HEALTH_ATTEMPTS" ]]; then
    exit 1
  fi
  sleep "$HEALTH_SLEEP"
done

# TERMINATE OLD INSTANCE
for OLD_ID in $OLD_IDS; do
  aws ec2 terminate-instances --region "$REGION" --instance-ids "$OLD_ID" >/dev/null
done
