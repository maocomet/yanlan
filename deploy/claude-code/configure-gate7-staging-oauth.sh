#!/bin/sh
set -eu
umask 0077

secret_file=/etc/yanlan/cc-worker-gate7-staging.secret.env
service_name=yanlan-cc-worker-gate7-staging.service

if [ ! -t 0 ]; then
  echo 'OAuth configuration requires an interactive terminal.' >&2
  exit 1
fi
if [ ! -f "$secret_file" ]; then
  echo 'Gate 7 staging worker secret file is missing.' >&2
  exit 1
fi

printf 'Paste the Claude Code OAuth/setup token (input hidden): ' >&2
tty_state="$(stty -g)"
trap 'stty "$tty_state"; exit 130' HUP INT TERM
stty -echo
if ! IFS= read -r oauth_token; then
  stty "$tty_state"
  exit 1
fi
stty "$tty_state"
trap - HUP INT TERM
printf '\n' >&2
if [ "${#oauth_token}" -lt 20 ]; then
  unset oauth_token
  echo 'OAuth token was not accepted.' >&2
  exit 1
fi

temporary_file="$(mktemp /etc/yanlan/.cc-worker-gate7-staging.XXXXXX)"
trap 'rm -f "$temporary_file"' EXIT HUP INT TERM
while IFS= read -r line; do
  case "$line" in
    CLAUDE_CODE_OAUTH_TOKEN=*) ;;
    *) printf '%s\n' "$line" >> "$temporary_file" ;;
  esac
done < "$secret_file"
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$oauth_token" >> "$temporary_file"
unset oauth_token
chown root:claude "$temporary_file"
chmod 0640 "$temporary_file"
mv -f "$temporary_file" "$secret_file"
trap - EXIT HUP INT TERM
systemctl restart "$service_name"
echo 'Gate 7 staging OAuth was stored without echoing and the worker was restarted.' >&2
