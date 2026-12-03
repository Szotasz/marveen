"""Provider controls: key file and descriptor handling, configuration, and the fixed Z.ai boundary."""
import os
import secrets
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import core  # noqa: E402
import worker_provider  # noqa: E402
from worker_errors import InvalidRequest, SetupError  # noqa: E402
from worker_provider import KeySource, PROVIDERS, ZaiProvider, load_key, provider_for  # noqa: E402

KEY = 'synthetic-' + secrets.token_hex(24)  # assembled at runtime; never stored in this source


class KeySourceConfig(unittest.TestCase):
    def test_exactly_one_source_and_no_key_material_is_held(self):
        with self.assertRaises(InvalidRequest):
            KeySource()
        with self.assertRaises(InvalidRequest):
            KeySource('/a', 3)
        for bad in (True, -1, '3', 1.5):
            with self.assertRaises(InvalidRequest):
                KeySource(fd=bad)
        self.assertEqual((KeySource('/a/b').path, KeySource('/a/b').fd), (os.path.abspath('/a/b'), None))
        self.assertEqual(KeySource(fd=3).fd, 3)
        self.assertNotIn('synthetic', repr(KeySource('/k')) + repr(KeySource(fd=3)))

    def test_configuration_comes_from_options_or_named_environment_only(self):
        self.assertEqual(KeySource.from_config(path='/k').path, '/k')
        self.assertEqual(KeySource.from_config(fd=' 7 ').fd, 7)
        with self.assertRaises(InvalidRequest):
            KeySource.from_config(path='', fd='')
        with self.assertRaises(InvalidRequest):
            KeySource.from_config(fd='three')
        with self.assertRaises(InvalidRequest):
            KeySource.from_config(path='/k', fd='3')
        with self.assertRaises(InvalidRequest):
            KeySource.from_config(path=None, fd=None)


class ProviderBoundary(unittest.TestCase):
    def test_only_zai_and_only_the_fixed_upstream_exist(self):
        self.assertEqual(core.ZAI_UPSTREAM, ('api.z.ai', 443))
        zai = provider_for('zai', KeySource('/unused'))
        self.assertEqual((zai.name, zai.upstream), ('zai', ('api.z.ai', 443)))
        self.assertEqual(set(PROVIDERS), {'zai'})
        for name in ('openai', 'anthropic', 'zai-backup', '', None, b'zai'):
            with self.assertRaises(InvalidRequest):
                provider_for(name)
        for upstream in (('api.z.ai', 444), ('other.example', 443), ('API.Z.AI.', 443), ('api.z.ai', '443'), None, 'api.z.ai'):
            with self.assertRaises(InvalidRequest):
                ZaiProvider(KeySource('/unused'), upstream)
        self.assertEqual(ZaiProvider(KeySource('/unused'), ('API.Z.AI', 443)).upstream, ('api.z.ai', 443))
        with self.assertRaises(InvalidRequest):
            ZaiProvider('/not-a-key-source')
        with self.assertRaises(SetupError):
            ZaiProvider().key()
        self.assertNotIn(KEY, repr(ZaiProvider(KeySource('/k'))))

    def test_the_key_is_read_only_when_execution_asks_and_never_cached(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'k'
            source.write_text(KEY + '\n')
            source.chmod(0o600)
            provider = provider_for('zai', KeySource(source))
            self.assertEqual(provider.key(), KEY)
            source.unlink()
            with self.assertRaises(SetupError):
                provider.key()
            self.assertFalse(list(Path(directory).iterdir()), 'reading a key writes nothing')


class KeyFileControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.file = self.root / 'the-key'
        self.file.write_text(KEY + '\n')
        self.file.chmod(0o600)

    def refused(self):
        with self.assertRaises(SetupError) as caught:
            load_key(KeySource(self.file))
        self.assertNotIn(KEY, str(caught.exception))
        self.assertNotIn(str(self.file), str(caught.exception), 'the diagnostic does not reveal where keys live')
        return str(caught.exception)

    def test_private_regular_file_of_the_current_user_is_accepted(self):
        self.assertEqual(load_key(KeySource(self.file)), KEY)

    def test_wide_modes_missing_directory_and_fifo_are_refused(self):
        for mode in (0o640, 0o400, 0o644, 0o666):
            self.file.chmod(mode)
            self.assertIn('mode 0600', self.refused())
        self.file.unlink()
        self.assertIn('does not exist', self.refused())
        self.file.mkdir()
        self.assertIn('not a regular file', self.refused())
        self.file.rmdir()
        os.mkfifo(self.file, 0o600)
        self.assertIn('not a regular file', self.refused())

    def test_no_symlink_in_the_last_component_or_in_a_parent(self):
        link = self.root / 'link'
        link.symlink_to(self.file)
        message = None
        with self.assertRaises(SetupError) as caught:
            load_key(KeySource(link))
        message = str(caught.exception)
        self.assertIn('symlink', message)
        (self.root / 'real').mkdir(mode=0o700)
        moved = self.root / 'real' / 'the-key'
        self.file.rename(moved)
        self.file = moved
        self.assertEqual(load_key(KeySource(moved)), KEY)
        (self.root / 'alias').symlink_to(self.root / 'real', target_is_directory=True)
        with self.assertRaises(SetupError) as caught:
            load_key(KeySource(self.root / 'alias' / 'the-key'))
        self.assertIn('symlink', str(caught.exception))

    def test_only_one_bounded_visible_token_is_a_key(self):
        for content in ('', '\n', 'short', 'a' * 513, 'two tokens', KEY + '\x00', KEY + '\nanother-token-value-here'):
            with self.subTest(content=content[:12]):
                self.file.write_text(content)
                self.assertIn('bounded token', self.refused())
        self.file.write_text(KEY + 'é')
        self.assertIn('not ASCII text', self.refused())
        self.file.write_bytes(b'x' * 5000)
        self.assertIn('too large', self.refused())


class KeyDescriptorControls(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_open_file_descriptor_holding_a_private_file(self):
        path = self.root / 'k'
        path.write_text(KEY + '\n')
        path.chmod(0o600)
        fd = os.open(path, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        self.assertEqual(load_key(KeySource(fd=fd)), KEY)
        os.fchmod(fd, 0o644)
        with self.assertRaises(SetupError) as caught:
            load_key(KeySource(fd=fd))
        self.assertIn('mode 0600', str(caught.exception))

    def test_pipe_delivers_the_key_and_is_bounded_in_time(self):
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        os.write(write_fd, (KEY + '\n').encode())
        os.close(write_fd)
        self.assertEqual(load_key(KeySource(fd=read_fd)), KEY)
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        with mock.patch.object(worker_provider, 'FD_WAIT_SECONDS', 0.2):
            started = time.monotonic()
            with self.assertRaises(SetupError) as caught:
                load_key(KeySource(fd=read_fd))
            self.assertIn('in time', str(caught.exception))
        self.assertLess(time.monotonic() - started, 10)

    def test_closed_directory_and_flooded_descriptors_are_refused(self):
        with self.assertRaises(SetupError) as caught:
            load_key(KeySource(fd=987))
        self.assertIn('not open', str(caught.exception))
        directory = os.open(self.root, os.O_RDONLY)
        self.addCleanup(os.close, directory)
        with self.assertRaises(SetupError):
            load_key(KeySource(fd=directory))
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        os.write(write_fd, b'x' * 9000)  # more than any key: refused before the writer ends
        with self.assertRaises(SetupError):
            load_key(KeySource(fd=read_fd))


if __name__ == '__main__':
    unittest.main()
