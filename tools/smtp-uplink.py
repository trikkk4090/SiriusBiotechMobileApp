"""Forward TLS bytes from Docker Desktop's host loopback to Gmail via Wi-Fi."""

import argparse
import select
import socket
import socketserver


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--interface", required=True, type=int)
    options = parser.parse_args()

    class GmailConnection(socketserver.BaseRequestHandler):
        def handle(self):
            try:
                destination = socket.getaddrinfo(
                    "smtp.gmail.com", 465, socket.AF_INET, socket.SOCK_STREAM
                )[0][4]
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as gmail:
                    gmail.settimeout(10)
                    # IP_UNICAST_IF on Windows selects an interface for this socket only.
                    gmail.setsockopt(socket.IPPROTO_IP, 31, socket.htonl(options.interface))
                    gmail.connect(destination)
                    self.request.settimeout(10)
                    peers = {self.request: gmail, gmail: self.request}
                    while True:
                        readable, _, _ = select.select(list(peers), [], [], 30)
                        if not readable:
                            return
                        for source in readable:
                            data = source.recv(65536)
                            if not data:
                                return
                            peers[source].sendall(data)
            except OSError:
                return

    with socketserver.ThreadingTCPServer(("127.0.0.1", 14650), GmailConnection) as server:
        server.daemon_threads = True
        server.serve_forever()


if __name__ == "__main__":
    main()
