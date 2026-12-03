"""Existing fixed-host egress regression controls, ported without private setup."""
import os, socket, struct, threading, time, tempfile, unittest, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import core
class EgressControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.d = self.temp.name

    def test_the_egress_filter_passes_its_upstream_and_nothing_else(self):
        echo = socket.socket()
        echo.bind(('127.0.0.1', 0))
        echo.listen(8)
        self.addCleanup(echo.close)

        def serve():
            while True:
                try:
                    c, _ = echo.accept()
                except OSError:
                    return
                c.sendall(c.recv(100))
                c.close()
        threading.Thread(target=serve, daemon=True).start()
        up = ('127.0.0.1', echo.getsockname()[1])
        path = os.path.join(self.d, 'e.sock')
        eg = core.Egress(path, upstream=up)
        self.addCleanup(eg.close)

        def ask(head, payload=None):
            s = socket.socket(socket.AF_UNIX)
            s.settimeout(10)
            s.connect(path)
            s.sendall(head)
            status = s.recv(200).split(b'\r\n')[0]
            if payload:
                s.sendall(payload)
                status += b' | ' + s.recv(100)
            s.close()
            return status.decode()
        self.assertEqual(ask(f'CONNECT 127.0.0.1:{up[1]} HTTP/1.1\r\nHost: x\r\n\r\n'.encode(), b'ping'), 'HTTP/1.1 200 Connection established | ping', 'control: the upstream is reachable')
        self.assertEqual(ask(f'CONNECT 127.0.0.1:{up[1] + 1} HTTP/1.1\r\n\r\n'.encode()), 'HTTP/1.1 403 Forbidden')
        self.assertEqual(ask(b'GET http://127.0.0.1/ HTTP/1.1\r\n\r\n'), 'HTTP/1.1 403 Forbidden')
        self.assertEqual((eg.allowed, eg.refused), (1, {f'127.0.0.1:{up[1] + 1}': 1, 'not a CONNECT': 1}))

    def egress_with_upstream(self):
        up = socket.socket()
        up.bind(('127.0.0.1', 0))
        up.listen(8)
        self.addCleanup(up.close)
        path = os.path.join(self.d, 'e.sock')
        eg = core.Egress(path, upstream=('127.0.0.1', up.getsockname()[1]))
        self.addCleanup(eg.close)
        return (eg, up, path, f'CONNECT 127.0.0.1:{up.getsockname()[1]} HTTP/1.1\r\n\r\n'.encode())

    @staticmethod
    def eof(s):
        s.settimeout(5)
        try:
            return s.recv(100) == b''
        except TimeoutError:
            return False
        except OSError:
            return True

    def tunnel(self, path, req, up):
        c = socket.socket(socket.AF_UNIX)
        c.connect(path)
        c.sendall(req)
        c.settimeout(5)
        self.assertTrue(c.recv(100).startswith(b'HTTP/1.1 200'))
        u, _ = up.accept()
        return (c, u)

    def test_egress_close_ends_live_tunnels_and_takes_no_new_connection(self):
        before = set(threading.enumerate())
        eg, up, path, req = self.egress_with_upstream()
        c, u = self.tunnel(path, req, up)
        self.addCleanup(c.close)
        self.addCleanup(u.close)
        c.sendall(b'ping')
        u.settimeout(5)
        self.assertEqual(u.recv(100), b'ping', 'control: the tunnel is live')
        eg.close()
        self.assertTrue(self.eof(u), 'close() ends the upstream side')
        self.assertTrue(self.eof(c), "and the agent's side")
        ours = lambda: [t for t in threading.enumerate() if t not in before and t.name.endswith(('(handle)', '(pump)'))]
        for _ in range(50):
            if not ours():
                break
            time.sleep(0.1)
        self.assertEqual(ours(), [], 'the handler ends although the upstream still holds its side open')
        late = socket.socket(socket.AF_UNIX)
        self.addCleanup(late.close)
        with self.assertRaises(OSError, msg='close() takes no new connection'):
            late.connect(path)

    def test_egress_an_upstream_reset_ends_the_tunnel_for_the_agent_too(self):
        eg, up, path, req = self.egress_with_upstream()
        c, u = self.tunnel(path, req, up)
        self.addCleanup(c.close)
        u.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
        u.close()
        self.assertTrue(self.eof(c), "the agent's side ends too")
        for _ in range(50):
            if not eg.live:
                break
            time.sleep(0.1)
        self.assertEqual(eg.live, set(), 'and the handler let go of both ends')

    def test_egress_lets_go_of_both_ends_on_the_error_path_and_at_a_normal_end(self):
        eg, up, path, req = self.egress_with_upstream()

        def settled():
            for _ in range(50):
                if not eg.live:
                    return True
                time.sleep(0.1)
            return False
        c = socket.socket(socket.AF_UNIX)
        c.connect(path)
        c.sendall(req)
        c.close()
        u, _ = up.accept()
        self.assertTrue(self.eof(u), 'the upstream end is closed')
        self.assertTrue(settled(), 'and the handler let go of both ends')
        u.close()
        c, u = self.tunnel(path, req, up)
        c.shutdown(socket.SHUT_WR)
        self.assertTrue(self.eof(u))
        u.sendall(b'late')
        u.close()
        self.assertEqual(c.recv(100), b'late', "the answer after the agent's half-close still arrives")
        self.assertTrue(self.eof(c))
        self.assertTrue(settled())
        c.close()

