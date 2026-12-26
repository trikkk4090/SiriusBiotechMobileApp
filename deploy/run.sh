#!/bin/bash
set -Eeuo pipefail
umask 077
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }
source deploy/storage.sh
source deploy/import.sh
export SIRIUS_DISK="$disk"
: "${SIRIUS_HOST:?Configure SIRIUS_HOST in /etc/default/sirius-vps}"
files=(-f compose.vps.yaml)
compose() { docker compose "${files[@]}" "$@"; }
exec 9>/run/sirius-vps.lock
flock -n 9 || fail "Startup already running"
open_storage
initialize_secrets
mail=disabled
if [[ -e $disk/private/smtp.enabled ]]; then
    [[ ! -e $disk/private/gmail.enabled ]] || fail "Choose only one mail provider"
    [[ -s $disk/private/smtp.env && ! -L $disk/private/smtp.env ]] || fail "Missing SMTP credentials"
    [[ $(stat -c '%u:%a' "$disk/private/smtp.env") == 10001:400 ]] || fail "Unexpected SMTP file permissions"
    if [[ -f $disk/config/server.env ]] && grep -Eq '^[[:space:]]*(export[[:space:]]+)?SMTP_' "$disk/config/server.env"; then
        fail "Conflicting SMTP settings in server.env"
    fi
    files+=(-f deploy/smtp.yaml)
    mail=smtp
elif [[ -e $disk/private/gmail.enabled ]]; then
    [[ -s $disk/private/gmail.json ]] || fail "Missing Gmail credentials"
    files+=(-f deploy/gmail.yaml)
    mail=gmail
fi
compose up -d --wait --wait-timeout 150 db
import_local
compose run --rm --no-deps -T migrate
compose up -d --wait --wait-timeout 650 api backup
if [[ -e $store/online ]]; then compose up -d --wait --wait-timeout 120 proxy; fi
if [[ $mail == gmail ]]; then
    compose exec -T api node --input-type=module -e '
      import {gmailAccount} from "./gmail.mjs";
      await gmailAccount(process.env.SIRIUS_GMAIL_FILE).token();
      console.log("Gmail token refreshed. No mail sent.");
    '
fi
if [[ ! -e $store/online ]]; then compose up -d --wait --wait-timeout 120 proxy; fi

# Validate the public identity via the local listener, including clients without SNI.
probe() {
    curl --noproxy '*' --connect-to "$SIRIUS_HOST:443:127.0.0.1:443" -s --max-time 10 "https://$SIRIUS_HOST/$1" "${@:2}"
}
for i in {1..60}; do
    if probe health -f | grep -q '"model":"ready"'; then break; fi
    sleep 5
done
probe health -f | grep -q '"model":"ready"' || fail "Check the TLS certificate, TCP 80/443 and SiriusAI"
probe health -f | grep -q "\"mail\":\"$mail\"" || fail "Unexpected mail configuration"
[[ $(probe api/v1/users/me -o /dev/null -w '%{http_code}') == 401 ]] || fail "Unexpected account response"
[[ $(probe admin -o /dev/null -w '%{http_code}') == 404 ]] || fail "Unexpected public panel"
touch "$store/online"
if [[ -s /run/sirius-vps/initial.sha256 ]] && cmp -s /run/sirius-vps/initial.sha256 "$disk/private/initial.sha256"; then
    rm -f /run/sirius-vps/{initial.dump,initial.sha256,server.env}
fi
echo "All Sirius services ready"
