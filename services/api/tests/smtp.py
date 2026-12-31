"""A mail server for tests. It keeps what it receives."""

import base64
import datetime
import ipaddress
import socketserver
import ssl
import threading
from email import message_from_bytes, policy
from email.message import EmailMessage
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID


def write_certificate(path: Path) -> Path:
    """Write a certificate for 127.0.0.1 with its key into one file."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "test mail server")])
    now = datetime.datetime.now(datetime.UTC)
    address = x509.IPAddress(ipaddress.ip_address("127.0.0.1"))
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([address]), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    encoding = serialization.Encoding.PEM
    private = key.private_bytes(
        encoding, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    path.write_bytes(certificate.public_bytes(encoding) + private)
    return path


class MailServer:
    """Listens on a free port until the with block ends."""

    def __init__(self, certificate: Path | None = None, *, tls_first: bool = False) -> None:
        self.received: list[EmailMessage] = []
        self.logins: list[str] = []
        self.encrypted: list[bool] = []
        self.refuse: str | None = None  # an answer to every recipient, such as "550 No such user"
        self._context: ssl.SSLContext | None = None
        if certificate:
            self._context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            self._context.load_cert_chain(certificate)
        self._tls_first = tls_first
        mail = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self) -> None:
                mail._talk(self.request)

        self._server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.port = self._server.server_address[1]

    def __enter__(self) -> "MailServer":
        threading.Thread(target=self._server.serve_forever, args=(0.05,), daemon=True).start()
        return self

    def __exit__(self, *_: object) -> None:
        self._server.shutdown()
        self._server.server_close()

    def _talk(self, connection) -> None:
        encrypted = self._tls_first
        if encrypted:
            connection = self._context.wrap_socket(connection, server_side=True)
        lines = connection.makefile("rb")

        def say(text: str) -> None:
            connection.sendall(f"{text}\r\n".encode())

        say("220 ready")
        while line := lines.readline().decode().strip():
            command = line.split()[0].upper()
            if command == "EHLO":
                say("250-test mail server")
                offers = ["AUTH PLAIN"] if encrypted else []
                offers += ["STARTTLS"] if self._context and not encrypted else []
                for offer in offers:
                    say(f"250-{offer}")
                say("250 OK")
            elif command == "STARTTLS":
                say("220 go ahead")
                connection = self._context.wrap_socket(connection, server_side=True)
                lines, encrypted = connection.makefile("rb"), True
            elif command == "AUTH":
                self.logins.append(base64.b64decode(line.split()[2]).decode().strip("\0"))
                say("235 welcome")
            elif command == "RCPT" and self.refuse:
                say(self.refuse)
            elif command == "DATA":
                say("354 go on")
                data = b""
                while (row := lines.readline()) != b".\r\n":
                    data += row.removeprefix(b".")  # SMTP doubles a dot that starts a line
                self.received.append(message_from_bytes(data, policy=policy.default))
                self.encrypted.append(encrypted)
                say("250 kept")
            elif command == "QUIT":
                say("221 bye")
                return
            else:
                say("250 OK")
