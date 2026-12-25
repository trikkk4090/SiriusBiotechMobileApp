import os
import smtplib
import unittest
from unittest.mock import Mock, patch

from mail import GmailUplink, delivery_error, send_mail


@patch.dict(os.environ, {
    'SMTP_HOST': 'smtp.example.test', 'SMTP_PORT': '465', 'SMTP_SECURITY': 'ssl',
    'SMTP_FROM': 'app@example.test', 'SMTP_USERNAME': 'app@example.test', 'SMTP_PASSWORD': 'test',
})
class MailTests(unittest.TestCase):
    def test_diagnostics_omit_addresses_and_message_text(self):
        failure = smtplib.SMTPRecipientsRefused({
            'person@example.test': (550, b'5.1.1 person@example.test unavailable')
        })
        self.assertEqual(delivery_error(failure), 'SMTPRecipientsRefused 550 5.1.1')
        self.assertEqual(delivery_error(smtplib.SMTPDataError(550, b'5.4.5 rejected')),
                         'SMTPDataError 550 5.4.5')
        self.assertEqual(delivery_error(TimeoutError('private detail')), 'TimeoutError')

    @patch('mail.smtplib.SMTP_SSL')
    def test_registration(self, smtp):
        client = smtp.return_value
        client.quit.side_effect = smtplib.SMTPServerDisconnected()
        send_mail('person@example.test', 'verify', '123456')
        client.login.assert_called_once_with('app@example.test', 'test')
        message = client.send_message.call_args.args[0]
        self.assertEqual(client.send_message.call_args.kwargs['to_addrs'], ['person@example.test'])
        self.assertEqual(message['From'].addresses[0].addr_spec, 'app@example.test')
        self.assertTrue(message['Date'])
        self.assertTrue(message['Message-ID'].endswith('@example.test>'))
        self.assertIn('входа', message['Subject'])
        self.assertIn('123456', message.get_content())
        self.assertNotIn('123456', message['Subject'])
        client.close.assert_called_once()

    @patch('mail.smtplib.SMTP')
    def test_reset(self, smtp):
        os.environ.update(SMTP_SECURITY='starttls', SMTP_PORT='587')
        send_mail('person@example.test', 'reset', '654321')
        client = smtp.return_value
        self.assertEqual([call[0] for call in client.method_calls], ['starttls', 'login', 'send_message', 'quit'])
        message = client.send_message.call_args.args[0]
        self.assertIn('сброса пароля', message['Subject'])
        self.assertIn('654321', message.get_content())

    @patch('mail.smtplib.SMTP_SSL')
    def test_deletion(self, smtp):
        send_mail('person@example.test', 'delete', '415263')
        message = smtp.return_value.send_message.call_args.args[0]
        self.assertIn('удаления аккаунта', message['Subject'])
        self.assertIn('415263', message.get_content())
        self.assertNotIn('415263', message['Subject'])

    def test_plaintext_rejected(self):
        os.environ['SMTP_SECURITY'] = 'none'
        with self.assertRaises(ValueError):
            send_mail('person@example.test', 'verify', '123456')

    @patch('mail.socket.create_connection')
    def test_uplink_keeps_gmail_tls_hostname(self, connect):
        context = Mock()
        client = GmailUplink(context=context, local_hostname='localhost')
        stream = connect.return_value.__enter__.return_value
        client._get_socket('smtp.gmail.com', 465, 5)
        connect.assert_called_once_with(('host.docker.internal', 14650), 5)
        context.wrap_socket.assert_called_once_with(stream, server_hostname='smtp.gmail.com')

    @patch('mail.smtplib.SMTP_SSL')
    @patch('mail.GmailUplink', side_effect=ConnectionRefusedError)
    def test_unavailable_uplink_falls_back_before_login(self, uplink, direct):
        os.environ.update(SMTP_GMAIL_UPLINK='true', SMTP_HOST='smtp.gmail.com')
        send_mail('person@example.test', 'test')
        uplink.assert_called_once()
        direct.return_value.login.assert_called_once()
        direct.return_value.send_message.assert_called_once()

    @patch('mail.smtplib.SMTP')
    @patch('mail.smtplib.SMTP_SSL', side_effect=TimeoutError)
    @patch('mail.GmailUplink', side_effect=ConnectionRefusedError)
    def test_gmail_alt_port_requires_tls(self, uplink, direct, smtp):
        os.environ.update(SMTP_GMAIL_UPLINK='true', SMTP_HOST='smtp.gmail.com')
        send_mail('person@example.test', 'reset', '123456')
        smtp.assert_called_once_with('smtp.gmail.com', 587, timeout=5)
        client = smtp.return_value
        self.assertEqual([call[0] for call in client.method_calls],
                         ['starttls', 'sock.settimeout', 'login', 'send_message', 'quit'])
        client.reset_mock()
        client.starttls.side_effect = smtplib.SMTPNotSupportedError()
        with self.assertRaises(smtplib.SMTPNotSupportedError):
            send_mail('person@example.test', 'reset', '123456')
        client.login.assert_not_called()
        client.send_message.assert_not_called()
        client.close.assert_called_once()

    @patch('mail.smtplib.SMTP_SSL')
    @patch('mail.GmailUplink')
    def test_uplink_does_not_retry_delivery(self, uplink, direct):
        os.environ.update(SMTP_GMAIL_UPLINK='true', SMTP_HOST='smtp.gmail.com')
        client = uplink.return_value
        client.send_message.side_effect = smtplib.SMTPServerDisconnected()
        with self.assertRaises(smtplib.SMTPServerDisconnected):
            send_mail('person@example.test', 'verify', '123456')
        client.send_message.assert_called_once()
        direct.assert_not_called()

    @patch('mail.smtplib.SMTP_SSL')
    @patch('mail.GmailUplink')
    def test_uplink_is_only_for_private_gmail_ssl(self, uplink, direct):
        for host, port, enabled in [('smtp.example.test', '465', 'true'),
                                    ('smtp.gmail.com', '2465', 'true'),
                                    ('smtp.gmail.com', '465', 'false')]:
            os.environ.update(SMTP_GMAIL_UPLINK=enabled, SMTP_HOST=host, SMTP_PORT=port)
            send_mail('person@example.test', 'test')
        uplink.assert_not_called()
        self.assertEqual(direct.return_value.send_message.call_count, 3)
