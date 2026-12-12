#!/usr/bin/env python3
"""The tailnet listener: when a certificate becomes an HTTPS listener, and what it marks Secure.

Nothing here starts a server. It covers the two decisions that are easy to get wrong and expensive
to notice: a half-configured pair must refuse to start rather than quietly serving plaintext, and
the token cookie must carry `Secure` only when the request really arrived over TLS.
"""
import asyncio
import datetime
import os
import ssl
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "relay"))
sys.path.insert(0, str(ROOT / "tests"))

from test_herdr_relay import _http_stubs, loaded_relay


def _write_self_signed(directory):
    """A throwaway cert for `load_cert_chain`, not a usable identity."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    cert_path = os.path.join(directory, "test.crt")
    key_path = os.path.join(directory, "test.key")
    with open(cert_path, "wb") as handle:
        handle.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(key_path, "wb") as handle:
        handle.write(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
    return cert_path, key_path


class TlsConfigTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._directory = tempfile.TemporaryDirectory()
        cls.cert, cls.key = _write_self_signed(cls._directory.name)

    @classmethod
    def tearDownClass(cls):
        cls._directory.cleanup()

    def test_no_certificate_means_no_tls_listener(self):
        with loaded_relay() as relay:
            self.assertIsNone(relay.tls_context())

    def test_half_a_pair_refuses_to_start(self):
        with mock.patch.dict(os.environ, {"HERDR_TLS_CERT": self.cert, "HERDR_TLS_KEY": ""}):
            with loaded_relay(relay_token="tok") as relay:
                with self.assertRaises(SystemExit) as raised:
                    relay.tls_context()
        self.assertIn("both", str(raised.exception))

    def test_a_certificate_without_a_token_refuses_to_start(self):
        """The TLS listener is reachable by every device on the tailnet."""
        with mock.patch.dict(os.environ, {"HERDR_TLS_CERT": self.cert, "HERDR_TLS_KEY": self.key}):
            with self.assertRaises(SystemExit) as raised:
                with loaded_relay():
                    pass
        self.assertIn("HERDR_RELAY_TOKEN", str(raised.exception))

    def test_a_missing_file_refuses_to_start(self):
        with mock.patch.dict(os.environ, {"HERDR_TLS_CERT": self.cert,
                                          "HERDR_TLS_KEY": os.path.join(self._directory.name, "gone.key")}):
            with loaded_relay(relay_token="tok") as relay:
                with self.assertRaises(SystemExit) as raised:
                    relay.tls_context()
        self.assertIn("not readable", str(raised.exception))

    def test_a_real_pair_builds_a_server_context(self):
        with mock.patch.dict(os.environ, {"HERDR_TLS_CERT": self.cert, "HERDR_TLS_KEY": self.key,
                                          "HERDR_TLS_HOST": "100.64.0.1", "HERDR_TLS_PORT": "9443"}):
            with loaded_relay(relay_token="tok") as relay:
                self.assertIsInstance(relay.tls_context(), ssl.SSLContext)
                self.assertEqual(relay.TLS_HOST, "100.64.0.1")
                self.assertEqual(relay.TLS_PORT, 9443)


class SecureCookieTests(unittest.TestCase):
    """`Secure` on the token cookie must follow the listener, not a guess about the network."""

    def _set_cookie(self, relay, is_tls, extra_headers=()):
        request = types.SimpleNamespace(
            path="/",
            headers=types.SimpleNamespace(
                raw_items=lambda: (("authorization", "Bearer tok"),) + tuple(extra_headers),
            ),
        )
        handler = relay.requesting_over(is_tls)
        with mock.patch.dict(sys.modules, _http_stubs(), clear=False):
            response = asyncio.run(handler(None, request))
        return next(value for name, value in response.headers
                    if name.lower() == "set-cookie")

    def test_tls_listener_marks_the_cookie_secure(self):
        with loaded_relay(relay_token="tok") as relay:
            cookie = self._set_cookie(relay, is_tls=True)
        self.assertIn("Secure", cookie)
        self.assertIn("HttpOnly", cookie)

    def test_plaintext_listener_does_not_claim_secure(self):
        with loaded_relay(relay_token="tok") as relay:
            self.assertNotIn("Secure", self._set_cookie(relay, is_tls=False))

    def test_a_proxy_that_terminated_tls_is_honoured(self):
        with loaded_relay(relay_token="tok") as relay:
            cookie = self._set_cookie(relay, is_tls=False,
                                      extra_headers=(("x-forwarded-proto", "https"),))
        self.assertIn("Secure", cookie)


if __name__ == "__main__":
    unittest.main()
