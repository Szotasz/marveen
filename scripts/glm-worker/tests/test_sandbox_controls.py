"""Actual Linux namespace controls; no provider request or real credential."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import core


class SandboxControls(unittest.TestCase):
    @unittest.skipUnless(sys.platform == 'linux', 'First version is Linux-only')
    def test_real_namespace_hides_host_environment_network_and_evaluator_key(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            work = root / 'work'
            work.mkdir()
            outside = root / 'host-canary'
            outside.write_text('host-only-' + secrets.token_hex(8))
            self.assertTrue(outside.read_text().startswith('host-only-'))
            server = socket.socket()
            server.bind(('127.0.0.1', 0))
            server.listen(4)
            self.addCleanup(server.close)
            port = server.getsockname()[1]
            with socket.create_connection(('127.0.0.1', port), timeout=2):
                pass
            proxy = core.Egress(str(root / 'proxy.sock'))
            self.addCleanup(proxy.close)
            token = ('synthetic-' + secrets.token_hex(24)).encode()
            token_hash = hashlib.sha256(token).hexdigest()
            program = '''import hashlib,json,os,socket
from pathlib import Path
out = {"home": sorted(os.listdir('/home')), "hostfile": Path(HOST_FILE).exists(),
       "parentenv": 'GLMW_PARENT_CANARY' in os.environ,
       "key": Path('/run/zai-token').exists(),
       "etc_hidden": [n for n in ('profile','hostname','machine-id') if Path('/etc',n).exists()]}
if out['key']:
    out['key_matches'] = hashlib.sha256(Path('/run/zai-token').read_bytes()).hexdigest() == TOKEN_HASH
try:
    s = socket.create_connection(('127.0.0.1', HOST_PORT), timeout=1)
    s.close(); out['hostnet'] = True
except OSError:
    out['hostnet'] = False
if Path('/run/zai-proxy.sock').exists():
    s = socket.socket(socket.AF_UNIX); s.settimeout(2); s.connect('/run/zai-proxy.sock')
    s.sendall(('CONNECT 127.0.0.1:'+str(HOST_PORT)+' HTTP/1.1\\r\\n\\r\\n').encode())
    out['proxy_status'] = s.recv(200).split(b' ')[1].decode(); s.close()
out['own_pids'] = len([p for p in Path('/proc').iterdir() if p.name.isdigit()])
print(json.dumps(out))
'''
            program = 'HOST_FILE=' + repr(str(outside)) + '\nHOST_PORT=' + str(port) + '\nTOKEN_HASH=' + repr(token_hash) + '\n' + program
            (work / 'probe.py').write_text(program)
            env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'PROXY_SOCK': str(root / 'proxy.sock'), 'GLMW_PARENT_CANARY': 'must-disappear'}
            read_fd, write_fd = os.pipe()
            os.write(write_fd, token)
            os.close(write_fd)
            try:
                command = [str(HERE / 'sandbox.sh'), str(work), str(read_fd), 'python3', '/work/probe.py']
                p = subprocess.run(command, env=env, pass_fds=(read_fd,), capture_output=True, text=True, timeout=15)
            finally:
                os.close(read_fd)
            self.assertEqual(p.returncode, 0, p.stderr)
            agent = json.loads(p.stdout)
            self.assertEqual(agent['home'], ['agent'])
            self.assertFalse(agent['hostfile'])
            self.assertFalse(agent['parentenv'])
            self.assertFalse(agent['hostnet'])
            self.assertTrue(agent['key'])
            self.assertTrue(agent['key_matches'])
            self.assertEqual(agent['etc_hidden'], [])
            self.assertEqual(agent['proxy_status'], '403')
            self.assertLess(agent['own_pids'], 10)
            # The evaluator has neither a credential fd nor an egress socket.
            p = subprocess.run([str(HERE / 'sandbox.sh'), str(work), '-', 'python3', '/work/probe.py'],
                               env={'PATH': env['PATH'], 'GLMW_PARENT_CANARY': 'must-disappear'},
                               capture_output=True, text=True, timeout=15)
            self.assertEqual(p.returncode, 0, p.stderr)
            evaluator = json.loads(p.stdout)
            self.assertFalse(evaluator['key'])
            self.assertFalse(evaluator['hostnet'])
            self.assertFalse(evaluator['parentenv'])
            self.assertFalse(evaluator['hostfile'])
            for path in root.rglob('*'):
                if path.is_file() and not path.is_symlink():
                    self.assertNotIn(token, path.read_bytes(), 'synthetic key must never be written to a host file')
            self.assertNotIn(token.decode(), json.dumps(command))


if __name__ == '__main__':
    unittest.main()
