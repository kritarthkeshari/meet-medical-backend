#!/usr/bin/env bash
#
# Provision coturn (TURN relay) on the Ubuntu EC2 box that runs the API.
#
# Why this is needed: STUN alone cannot carry media. When either party is on
# mobile data (carrier-grade NAT) no direct peer-to-peer path exists and every
# call connects at the signaling layer but transfers no audio or video. A TURN
# relay is the only fix.
#
# Usage (as root on the EC2 instance):
#   sudo TURN_REALM=api-docnity.digontom.com \
#        TURN_USER=docnity \
#        TURN_PASS='<a-long-random-secret>' \
#        bash scripts/setup-coturn.sh
#
set -euo pipefail

TURN_REALM="${TURN_REALM:?set TURN_REALM to your API domain}"
TURN_USER="${TURN_USER:?set TURN_USER}"
TURN_PASS="${TURN_PASS:?set TURN_PASS}"

# EC2 gives the instance a *private* IP on its NIC and maps a public/Elastic IP
# to it. coturn advertises whatever it binds to, so without an explicit
# external-ip mapping it hands out the unroutable 172.x/10.x address and every
# relay candidate is dead on arrival. This is the single most common reason
# coturn "runs fine" on EC2 and still fails.
#
# IMDSv2 first, falling back to IMDSv1 on older instances.
TOKEN="$(curl -s -X PUT 'http://169.254.169.254/latest/api/token' \
  -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' || true)"
if [ -n "${TOKEN}" ]; then
  META_AUTH=(-H "X-aws-ec2-metadata-token: ${TOKEN}")
else
  META_AUTH=()
fi
PRIVATE_IP="$(curl -s "${META_AUTH[@]}" http://169.254.169.254/latest/meta-data/local-ipv4)"
PUBLIC_IP="$(curl -s "${META_AUTH[@]}" http://169.254.169.254/latest/meta-data/public-ipv4)"

: "${PRIVATE_IP:?could not read private IP from instance metadata}"
: "${PUBLIC_IP:?could not read public IP from instance metadata — attach an Elastic IP}"

echo "Detected EC2 addresses: public=${PUBLIC_IP} private=${PRIVATE_IP}"

apt-get update -y
apt-get install -y coturn

# Enable the service (ships disabled on Debian/Ubuntu).
sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn

CERT_DIR="/etc/letsencrypt/live/${TURN_REALM}"
TLS_LINES=""
if [ -f "${CERT_DIR}/fullchain.pem" ]; then
  # Reuse the existing API certificate so turns:5349 works. TLS on 443/5349 is
  # what gets through restrictive hospital and corporate firewalls.
  TLS_LINES="cert=${CERT_DIR}/fullchain.pem
pkey=${CERT_DIR}/privkey.pem"
  echo "Found TLS certificate for ${TURN_REALM} — enabling turns:"
else
  echo "WARNING: no certificate at ${CERT_DIR}; TLS relay (turns:) will be unavailable."
fi

cat > /etc/turnserver.conf <<EOF
# Managed by scripts/setup-coturn.sh

listening-port=3478
tls-listening-port=5349

# Map the private NIC address to the public/Elastic IP (see note above).
external-ip=${PUBLIC_IP}/${PRIVATE_IP}
listening-ip=${PRIVATE_IP}

realm=${TURN_REALM}
server-name=${TURN_REALM}

# Long-term credentials. Rotate by re-running this script with a new TURN_PASS
# and updating TURN_CREDENTIAL in the API environment.
lt-cred-mech
user=${TURN_USER}:${TURN_PASS}

fingerprint
${TLS_LINES}

# Relay only what a call needs.
no-cli
no-multicast-peers
no-tlsv1
no-tlsv1_1

# Keep the relay port range narrow so the security group stays manageable.
min-port=49160
max-port=49200

# Refuse to relay to internal ranges — an open TURN server is abusable as a
# proxy into your own VPC.
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=169.254.0.0-169.254.255.255

syslog
EOF

systemctl enable coturn
systemctl restart coturn
sleep 2
systemctl --no-pager --lines=15 status coturn || true

cat <<EOF

────────────────────────────────────────────────────────────────────────
coturn is configured. Two things remain:

1) OPEN THESE PORTS in the EC2 security group (inbound, source 0.0.0.0/0):
     3478/tcp   3478/udp     TURN
     5349/tcp   5349/udp     TURN over TLS
     49160-49200/udp         relay range (set above)

   UDP is the one people forget. Without it the relay falls back to TCP and
   audio quality suffers badly.

2) SET THESE on the API and restart it:
     TURN_URLS=turn:${TURN_REALM}:3478,turns:${TURN_REALM}:5349?transport=tcp
     TURN_USERNAME=${TURN_USER}
     TURN_CREDENTIAL=${TURN_PASS}

   GET /api/v1/webrtc/ice-servers should then return hasRelay: true.

Verify from your laptop:
   npx -y stun-client ${TURN_REALM}:3478      # or use the Trickle ICE page
────────────────────────────────────────────────────────────────────────
EOF
