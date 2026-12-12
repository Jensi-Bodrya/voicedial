"""Bind a tiny HTTP health listener when a host injects PORT (Railway, Fly)."""

from __future__ import annotations

import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def configured_health_port(env: dict[str, str] | None = None) -> int | None:
    source = env if env is not None else os.environ
    raw = str(source.get("PORT") or "").strip()
    if not raw:
        return None
    port = int(raw)
    if port <= 0:
        raise ValueError("PORT must be a positive integer")
    return port


def start_port_health_server(env: dict[str, str] | None = None) -> ThreadingHTTPServer | None:
    port = configured_health_port(env)
    if port is None:
        return None

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, _format: str, *_args: object) -> None:
            return

    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    thread = threading.Thread(target=server.serve_forever, name="health-http", daemon=True)
    thread.start()
    return server
