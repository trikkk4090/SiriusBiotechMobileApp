"""Shared MIME messages for Gmail API and local SMTP delivery."""
from base64 import urlsafe_b64encode
from email import policy
from http.client import HTTPSConnection
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import formatdate, make_msgid, parseaddr
import json
import os
import re
import smtplib
import socket
import ssl
import sys


class GmailUplink(smtplib.SMTP_SSL):
    """Docker Desktop forwards the TCP stream. TLS still terminates at Gmail."""

    def _get_socket(self, host, port, timeout):
        with socket.create_connection(("host.docker.internal", 14650), timeout) as stream:
            return self.context.wrap_socket(stream, server_hostname=host)


def smtp_ssl(host, port, context):
    if (os.environ.get("SMTP_GMAIL_UPLINK") != "true"
            or host.lower() != "smtp.gmail.com" or port != 465):
        return smtplib.SMTP_SSL(host, port, timeout=10, context=context)

    # Try other routes only before authentication. Never replay a submitted message.
    for connect in (GmailUplink, smtplib.SMTP_SSL):
        try:
            client = connect(host, port, timeout=5, context=context)
        except smtplib.SMTPResponseException:
            raise
        except OSError:
            continue
        client.sock.settimeout(10)
        return client

    client = smtplib.SMTP(host, 587, timeout=5)
    try:
        client.starttls(context=context)
        client.sock.settimeout(10)
        return client
    except Exception:
        client.close()
        raise


class GmailUnauthorized(Exception):
    pass


def send_gmail(message, bearer):
    # One POST to a fixed origin. Never follow redirects or replay a submission.
    raw = urlsafe_b64encode(message.as_bytes(policy=policy.SMTP)).decode("ascii")
    connection = HTTPSConnection("gmail.googleapis.com", timeout=12)
    try:
        connection.request("POST", "/gmail/v1/users/me/messages/send",
                           body=json.dumps({"raw": raw}),
                           headers={"Authorization": "Bearer " + bearer,
                                    "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status == 401:
            raise GmailUnauthorized()
        if response.status != 200 or not json.loads(response.read(65536)).get("id"):
            raise RuntimeError("Gmail rejected submission")
    finally:
        connection.close()


def send_mail(recipient, purpose, code=None, bearer=None):
    env = os.environ
    message = EmailMessage()
    name, sender = parseaddr(env["SMTP_FROM"])
    message["From"] = Address(name or "Sirius.Biotech", addr_spec=sender)
    message["Date"] = formatdate(usegmt=True)
    message["Message-ID"] = make_msgid(domain=message["From"].addresses[0].domain)
    message["To"] = Address(addr_spec=recipient)
    if purpose == "test":
        message["Subject"] = "Проверка почты Sirius.Biotech"
        message.set_content(
            "Это тестовое письмо с сервера Sirius.Biotech. Если вы его получили, "
            "доставка почты работает. Никаких действий не требуется."
        )
    else:
        action = {"verify": "входа", "delete": "удаления аккаунта", "reset": "сброса пароля"}[purpose]
        message["Subject"] = f"Код {action} в Sirius.Biotech"
        message.set_content(
            f"Ваш код для {action}: {code}\n\n"
            "Код действует 10 минут и используется один раз. Никому его не сообщайте.\n"
            "Если вы не запрашивали код, проигнорируйте это письмо."
        )

    if bearer is not None:
        return send_gmail(message, bearer)

    security = env.get("SMTP_SECURITY", "ssl").lower()
    if security not in ("ssl", "starttls"):
        raise ValueError("TLS is required")
    host = env["SMTP_HOST"]
    port = int(env.get("SMTP_PORT") or (465 if security == "ssl" else 587))
    context = ssl.create_default_context()
    if security == "ssl":
        client = smtp_ssl(host, port, context)
    else:
        client = smtplib.SMTP(host, port, timeout=10)
    try:
        if security == "starttls":
            client.starttls(context=context)
        if env.get("SMTP_USERNAME"):
            client.login(env["SMTP_USERNAME"], env["SMTP_PASSWORD"])
        client.send_message(message, to_addrs=[recipient])
    finally:
        # DATA acceptance is final even if the server disconnects during QUIT.
        try:
            client.quit()
        except (OSError, smtplib.SMTPException):
            client.close()


def delivery_error(exc):
    """Return only the failure type and numeric SMTP status, never message text."""
    status = getattr(exc, "smtp_code", None)
    detail = getattr(exc, "smtp_error", b"")
    if isinstance(exc, smtplib.SMTPRecipientsRefused) and exc.recipients:
        status, detail = next(iter(exc.recipients.values()))
    result = type(exc).__name__
    if isinstance(status, int) and 400 <= status <= 599:
        result += f" {status}"
        if isinstance(detail, bytes):
            match = re.match(rb"[45]\.\d{1,3}\.\d{1,3}\b", detail)
            if match:
                result += " " + match.group().decode("ascii")
    return result


if __name__ == "__main__":
    try:
        send_mail(**json.load(sys.stdin))
    except Exception as exc:
        print(delivery_error(exc), file=sys.stderr)
        sys.exit(1)
