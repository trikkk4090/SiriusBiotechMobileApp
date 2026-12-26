#!/bin/bash
# First-time enrollment only. The application password is read directly by the VPS.
set +x
set -Eeuo pipefail
umask 077
ulimit -c 0
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 && $(pwd -P) == /opt/sirius-vps ]] || fail "Run this installer on the Sirius VPS as root."
source deploy/storage.sh
export COMPOSE_DISABLE_ENV_FILE=1 SIRIUS_DISK="$disk"
private=$disk/private
sender=${SIRIUS_SMTP_SENDER:?Set SIRIUS_SMTP_SENDER to the sending Gmail account}
[[ $sender =~ ^[a-zA-Z0-9._+-]+@gmail\.com$ ]] || fail "Expected a Gmail address"
exec 8>/run/sirius-smtp.lock
flock -n 8 || fail "Another SMTP setup is open."
systemctl is-active --quiet sirius-vps || fail "Start Sirius first."
[[ -b $device && -d $private && ! -L $private ]] || fail "Missing private storage"
[[ $(findmnt -rn -o MAJ:MIN --mountpoint "$disk") == "$(lsblk -dnro MAJ:MIN "$device")" ]] || fail "Unexpected storage"
[[ ! -e $private/gmail.enabled ]] || fail "Gmail API is already enabled."
[[ ! -e $private/smtp.enabled && ! -e $private/smtp.env && ! -L $private/smtp.env ]] ||
    fail "SMTP credentials already installed. Refusing to overwrite."
if [[ -f $disk/config/server.env ]] && grep -Eq '^[[:space:]]*(export[[:space:]]+)?SMTP_' "$disk/config/server.env"; then
    fail "Conflicting SMTP settings in server.env"
fi
compose() { docker compose -f compose.vps.yaml "$@"; }
compose -f deploy/smtp.yaml config -q
compose exec -T api node --input-type=module -e '
  const h=await (await fetch("http://127.0.0.1:8080/health")).json();
  if(!h.ok || h.mail!=="disabled") process.exit(1);
'
echo "Gmail SMTP 465 / TLS  |  $sender"
if [[ ${1:-} == --check ]]; then echo "Preflight OK. No changes."; exit 0; fi
[[ $# == 0 && -t 0 ]] || fail "Use an interactive SSH terminal without arguments."
echo "Введите только пароль приложения Google (16 букв). Ввод скрыт."
IFS= read -r -s -t 600 password || fail "Ввод отменён."
echo
password=${password// /}
[[ $password =~ ^[a-z]{16}$ ]] || fail "Нужны 16 латинских букв пароля приложения. Настройки не изменены."

# Authenticate before changing anything. Do not log server responses or submit a message.
printf '%s' "$password" | compose exec -T api python -c '
import smtplib, ssl, sys
try:
    smtp = smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=15, context=ssl.create_default_context())
    try:
        smtp.login(sys.argv[1], sys.stdin.read())
    finally:
        smtp.close()
except smtplib.SMTPAuthenticationError:
    sys.exit("Google не принял пароль приложения. Настройки не изменены.")
except (OSError, smtplib.SMTPException) as exc:
    sys.exit("SMTP connection failed: " + type(exc).__name__)
' "$sender"
echo "Вход в Gmail подтверждён. Применяю настройки сервера..."
tmp=$(mktemp "$private/.smtp.XXXXXXXX")
installed=0
cleanup() {
    unset password
    rm -f -- "$tmp"
    if ((installed)); then
        echo "Ошибка запуска. Возвращаю прежние настройки." >&2
        rm -f -- "$private/smtp.enabled" "$private/smtp.env"
        systemctl reload sirius-vps || echo "Check systemctl status sirius-vps" >&2
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf 'SMTP_HOST=smtp.gmail.com\nSMTP_PORT=465\nSMTP_SECURITY=ssl\nSMTP_USERNAME=%s\nSMTP_FROM=%s\nSMTP_PASSWORD=%s\n' \
    "$sender" "$sender" "$password" > "$tmp"
unset password
chown 10001 "$tmp"
chmod 0400 "$tmp"
ln "$tmp" "$private/smtp.env"
installed=1
touch "$private/smtp.enabled"
systemctl reload sirius-vps
installed=0
echo "SMTP включён. Проверены авторизация и доступность сервера. Писем не отправлено."
