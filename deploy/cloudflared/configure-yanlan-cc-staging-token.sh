#!/usr/bin/env bash
set -Eeuo pipefail
set +x

service_name=cloudflared-yanlan-cc-staging.service
service_user=cloudflared-yanlan
token_dir=/etc/cloudflared-yanlan
token_file="$token_dir/yanlan-cc-staging.token"

if [[ "$(id -u)" -ne 0 ]]; then
  echo 'Run this helper as root on the CC staging host.' >&2
  exit 1
fi

getent passwd "$service_user" >/dev/null || {
  echo 'The dedicated cloudflared-yanlan service user is missing.' >&2
  exit 1
}
systemctl cat "$service_name" >/dev/null || {
  echo 'The dedicated Yanlan staging tunnel unit is missing.' >&2
  exit 1
}
if [[ -e "$token_file" ]]; then
  echo 'A staging tunnel token file already exists; refusing to overwrite it.' >&2
  exit 1
fi

install -d -o root -g "$service_user" -m 0750 "$token_dir"
IFS= read -r -s -p 'Paste the yanlan-cc-staging tunnel token: ' tunnel_token
printf '\n' >&2
if [[ -z "$tunnel_token" || "$tunnel_token" == *$'\n'* || "$tunnel_token" == *$'\r'* ]]; then
  unset tunnel_token
  echo 'The token was empty or malformed; nothing was written.' >&2
  exit 1
fi

temporary_file="$(mktemp --tmpdir="$token_dir" .yanlan-cc-staging.token.XXXXXX)"
cleanup() {
  unset tunnel_token
  if [[ -n "${temporary_file:-}" ]]; then
    rm -f -- "$temporary_file"
  fi
}
trap cleanup EXIT
printf '%s\n' "$tunnel_token" > "$temporary_file"
unset tunnel_token
chown root:"$service_user" "$temporary_file"
chmod 0640 "$temporary_file"
mv -- "$temporary_file" "$token_file"
temporary_file=

systemctl daemon-reload
systemctl enable --now "$service_name"
echo 'The dedicated Yanlan staging tunnel service was enabled and started.' >&2
