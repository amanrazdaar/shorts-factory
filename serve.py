#!/usr/bin/env python3
"""Local HTTP static server with COOP/COEP headers for testing FFmpeg.wasm & PWA."""
import http.server
import os
import socketserver
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
ROOT = os.path.dirname(os.path.abspath(__file__))

class IsolationHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def guess_type(self, path):
        if path.endswith(".wasm"):
            return "application/wasm"
        if path.endswith(".webmanifest"):
            return "application/manifest+json"
        if path.endswith(".js") or path.endswith(".mjs"):
            return "text/javascript"
        return super().guess_type(path)

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("0.0.0.0", PORT), IsolationHandler) as httpd:
    print(f"Serving Shorts Factory at http://localhost:{PORT} (COOP/COEP enabled)")
    httpd.serve_forever()
