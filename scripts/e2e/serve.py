"""Fake HRMS for the e2e test, served over HTTPS on 127.0.0.1:8443.

Mimics how the real HRMS answers (observed behind Cloudflare):
  /           302 -> /people     what the office network sees (redirect to the app/login)
  /outside    403 Forbidden      what everyone outside the office sees
  /people     the page with the "Checked In" block (www/people)
"""
import http.server, ssl, sys, os
os.chdir(sys.argv[1])


class H(http.server.SimpleHTTPRequestHandler):
    def guess_type(self, path):
        return 'text/html'

    def log_message(self, *a):
        pass

    def _route(self):
        if self.path == '/':
            self.send_response(302)
            self.send_header('Location', '/people')
            self.end_headers()
            return True
        if self.path.startswith('/outside'):
            self.send_error(403, 'Forbidden')
            return True
        return False

    def do_HEAD(self):
        if not self._route():
            super().do_HEAD()

    def do_GET(self):
        if not self._route():
            super().do_GET()


srv = http.server.ThreadingHTTPServer(('127.0.0.1', 8443), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(sys.argv[2], sys.argv[3])
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
srv.serve_forever()
