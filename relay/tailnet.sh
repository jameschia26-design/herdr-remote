#!/bin/bash
# tailnet.sh — relay over HTTPS on the tailnet, no cloudflared and no public URL.
#
# What it adds on top of start.sh: a certificate for this machine's ts.net name, a token (the TLS
# listener is reachable by every device on the tailnet, so it is never tokenless), and web-push
# keys so the phone can notify. The relay itself still binds loopback; a second listener speaks
# HTTPS on the tailnet IP, which is what a browser needs for a secure context (PWA install, Push).
#
#   ./tailnet.sh                     # watch local herdr only
#   HERDR_REMOTES=pc25 ./tailnet.sh  # also watch another tailnet machine over SSH
#
# Config and secrets are the same files start.sh uses: ~/.config/herdr-remote/{config,secrets}.env
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG_DIR="${HERDR_CONFIG_DIR:-$HOME/.config/herdr-remote}"
SECRETS_FILE="$CONFIG_DIR/secrets.env"
CERT_DIR="$CONFIG_DIR/certs"
PORT="${HERDR_RELAY_PORT:-8375}"

die() { echo "Error: $*" >&2; exit 1; }

PYTHON=""
for candidate in python3 python; do
    if "$candidate" -c 'pass' >/dev/null 2>&1; then PYTHON="$candidate"; break; fi
done
[ -n "$PYTHON" ] || die "Python 3 is required."

command -v tailscale >/dev/null 2>&1 || die "tailscale CLI not found on PATH."

# --- tailnet name ----------------------------------------------------------------------------
DNS_NAME="$(tailscale status --json | "$PYTHON" -c '
import json, sys
status = json.load(sys.stdin)
self_node = status.get("Self") or {}
print((self_node.get("DNSName") or "").rstrip("."))
')"
[ -n "$DNS_NAME" ] || die "No MagicDNS name for this machine. Enable MagicDNS and HTTPS certificates in the tailnet admin console."
TAILNET_IP="$(tailscale ip -4 | head -n 1)"
[ -n "$TAILNET_IP" ] || die "No tailnet IPv4 address; is tailscaled running?"

# --- certificate ----------------------------------------------------------------------------
# Cheap when cached (tens of milliseconds) and Tailscale renews as the expiry approaches, so it
# runs on every start rather than tracking dates here. Only a long-running relay can outlive its
# certificate: restart it before the 90 days are up, and this refreshes.
mkdir -p "$CERT_DIR"
chmod 700 "$CERT_DIR"
TLS_CERT="$CERT_DIR/$DNS_NAME.crt"
TLS_KEY="$CERT_DIR/$DNS_NAME.key"
echo "Certificate: $DNS_NAME"
tailscale cert --cert-file "$TLS_CERT" --key-file "$TLS_KEY" "$DNS_NAME" >/dev/null
chmod 600 "$TLS_KEY"

# --- token -----------------------------------------------------------------------------------
if [ -z "${HERDR_RELAY_TOKEN:-}" ] && [ -f "$SECRETS_FILE" ]; then
    HERDR_RELAY_TOKEN="$(sed -n 's/^HERDR_RELAY_TOKEN=//p' "$SECRETS_FILE" | tail -n 1)"
fi
if [ -z "${HERDR_RELAY_TOKEN:-}" ]; then
    HERDR_RELAY_TOKEN="$("$PYTHON" -c 'import secrets; print(secrets.token_hex(32))')"
    mkdir -p "$CONFIG_DIR"
    umask 077
    printf 'HERDR_RELAY_TOKEN=%s\n' "$HERDR_RELAY_TOKEN" >> "$SECRETS_FILE"
    echo "Generated a relay token (saved to $SECRETS_FILE)"
fi

# --- web push keys ---------------------------------------------------------------------------
# Without these the phone subscribes to nothing: /api/vapid-public-key answers empty and the Push
# toggle stays off. Same generator install-service.sh uses.
if [ -z "${HERDR_VAPID_PUBLIC:-}" ] && [ -f "$SECRETS_FILE" ]; then
    HERDR_VAPID_PUBLIC="$(sed -n 's/^HERDR_VAPID_PUBLIC=//p' "$SECRETS_FILE" | tail -n 1)"
    HERDR_VAPID_PRIVATE="$(sed -n 's/^HERDR_VAPID_PRIVATE=//p' "$SECRETS_FILE" | tail -n 1)"
fi
if [ -z "${HERDR_VAPID_PUBLIC:-}" ] && command -v uv >/dev/null 2>&1; then
    if VAPID_KEYS="$(uv run --quiet --with py-vapid "$PYTHON" - <<'VAPID_PY' 2>/dev/null
import base64
from py_vapid import Vapid01
from cryptography.hazmat.primitives import serialization

v = Vapid01()
v.generate_keys()
b64 = lambda raw: base64.urlsafe_b64encode(raw).decode().rstrip("=")
print(b64(v.private_key.private_numbers().private_value.to_bytes(32, "big")))
print(b64(v.public_key.public_bytes(serialization.Encoding.X962,
                                    serialization.PublicFormat.UncompressedPoint)))
VAPID_PY
)"; then
        HERDR_VAPID_PRIVATE="$(printf '%s\n' "$VAPID_KEYS" | sed -n 1p)"
        HERDR_VAPID_PUBLIC="$(printf '%s\n' "$VAPID_KEYS" | sed -n 2p)"
        umask 077
        if [ -n "$HERDR_VAPID_PRIVATE" ] && [ -n "$HERDR_VAPID_PUBLIC" ]; then
            {
                printf 'HERDR_VAPID_PUBLIC=%s\n' "$HERDR_VAPID_PUBLIC"
                printf 'HERDR_VAPID_PRIVATE=%s\n' "$HERDR_VAPID_PRIVATE"
            } >> "$SECRETS_FILE"
            echo "Generated web-push keys (saved to $SECRETS_FILE)"
        fi
    else
        echo "Warning: could not generate web-push keys. Notifications stay off; the app works." >&2
    fi
fi

export HERDR_TLS_CERT="$TLS_CERT"
export HERDR_TLS_KEY="$TLS_KEY"
export HERDR_TLS_HOST="${HERDR_TLS_HOST:-$TAILNET_IP}"
export HERDR_TLS_PORT="${HERDR_TLS_PORT:-$PORT}"
export HERDR_RELAY_PORT="$PORT"
export HERDR_RELAY_HOST="${HERDR_RELAY_HOST:-127.0.0.1}"
export HERDR_RELAY_TOKEN
export HERDR_VAPID_PUBLIC="${HERDR_VAPID_PUBLIC:-}"
export HERDR_VAPID_PRIVATE="${HERDR_VAPID_PRIVATE:-}"
# The tailnet replaces the tunnel. Leaving a mode set would start cloudflared as well, which is
# exactly the public exposure this route avoids.
export HERDR_TUNNEL_MODE=none

echo ""
echo "Phone / browser:  https://$DNS_NAME:$HERDR_TLS_PORT/?token=$HERDR_RELAY_TOKEN"
echo "Local clients:    ws://127.0.0.1:$PORT"
# Scan-to-pair: the same link as a QR, only when a human is actually looking at a terminal. Written
# to a log or a pipe it would be noise, and the token is already printed above either way.
if [ -t 1 ] && command -v uv >/dev/null 2>&1; then
    echo ""
    echo "Scan with the phone camera — this links the app, token included:"
    echo ""
    uv run --quiet "$SCRIPT_DIR/connect_qr.py" "https://$DNS_NAME:$HERDR_TLS_PORT/?token=$HERDR_RELAY_TOKEN" || \
        echo "(QR unavailable; open the address above instead)"
    echo ""
fi
# start.sh loads config.env for the relay itself, but this line runs before that, so the file has
# to be read here too or the hint below contradicts a config that already sets it.
if [ -z "${HERDR_REMOTES:-}" ] && ! grep -q '^HERDR_REMOTES=.' "$CONFIG_DIR/config.env" 2>/dev/null; then
    echo ""
    echo "Watching this machine only. Set HERDR_REMOTES=<ssh-host>[,<host>] to add another"
    echo "tailnet machine (its team must run herdr; ssh must log in without a password)."
fi
echo ""

exec "$SCRIPT_DIR/start.sh"
