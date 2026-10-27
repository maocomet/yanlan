#!/bin/sh
set -eu

CONFIG_FILE="${YANLAN_HEALTHCHECK_CONFIG:-/etc/yanlan-healthcheck.conf}"
STATE_DIR="/var/lib/yanlan-healthcheck"
STATE_FILE="$STATE_DIR/state"

if [ ! -r "$CONFIG_FILE" ]; then
  logger -t yanlan-healthcheck "configuration missing: $CONFIG_FILE"
  exit 1
fi

# shellcheck disable=SC1090
. "$CONFIG_FILE"

: "${BASE_URL:=https://yanlan.maomao.im}"
: "${NTFY_SERVER:=https://ntfy.sh}"
: "${NTFY_TOPIC:?NTFY_TOPIC is required}"

mkdir -p "$STATE_DIR"
previous="unknown"
if [ -r "$STATE_FILE" ]; then
  previous=$(cat "$STATE_FILE")
fi

failures=""

check_endpoint() {
  path="$1"
  body=$(curl --fail --silent --show-error --max-time 20 "$BASE_URL$path" 2>/dev/null) || {
    failures="$failures $path(http)"
    return
  }

  if ! printf '%s' "$body" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"'; then
    failures="$failures $path(status)"
    return
  fi

  if [ "$path" = "/readyz" ] && ! printf '%s' "$body" | grep -Eq '"db"[[:space:]]*:[[:space:]]*"ok"'; then
    failures="$failures $path(db)"
  fi
}

notify() {
  priority="$1"
  message="$2"
  curl --fail --silent --show-error --max-time 20 \
    -H "Title: Yanlan backend monitor" \
    -H "Priority: $priority" \
    -H "Tags: warning,computer" \
    --data-binary "$message" \
    "$NTFY_SERVER/$NTFY_TOPIC" >/dev/null
}

check_endpoint "/healthz"
check_endpoint "/readyz"

checked_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
if [ -n "$failures" ]; then
  message="Yanlan backend unhealthy at $checked_at. Failed:$failures. Host: $(hostname)."
  logger -t yanlan-healthcheck "$message"
  if ! notify "urgent" "$message"; then
    logger -t yanlan-healthcheck "ntfy delivery failed"
  fi
  printf '%s\n' "failed" >"$STATE_FILE"
  exit 1
fi

logger -t yanlan-healthcheck "healthz and readyz are healthy"
if [ "$previous" = "failed" ]; then
  message="Yanlan backend recovered at $checked_at. healthz and readyz are healthy. Host: $(hostname)."
  if ! notify "default" "$message"; then
    logger -t yanlan-healthcheck "recovery notification delivery failed"
  fi
fi
printf '%s\n' "ok" >"$STATE_FILE"
