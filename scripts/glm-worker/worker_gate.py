"""Fail-closed outgoing gate: generic secret shapes, binary data and size.

Nothing here depends on a private name list, roster or vault. The families are content
shapes that are public knowledge. Each probe used by the startup self-control is assembled
from pieces at runtime, so no secret-shaped literal is stored in this source.

The gate proves itself when it is created: a negative control (every family must refuse its
own synthetic probe) and a positive control (ordinary prose and code must pass). A gate that
cannot prove itself refuses everything instead of clearing content.
"""
import re

import core
from worker_errors import GateRefused

# (family, literal that any match must contain, pattern, runtime probe)
FAMILIES = (
    ('bearer-token', 'bearer', re.compile(r'(?<![A-Za-z0-9])bearer[ \t]+[A-Za-z0-9\-._~+/]{20,}={0,2}', re.I), 'Bea' + 'rer ' + 'q7' * 16),
    ('api-key', 'sk-', re.compile(r'(?<![A-Za-z0-9])sk-(?:ant-|proj-|org-)?[A-Za-z0-9_\-]{20,}'), 's' + 'k-' + 'a1' * 20),
    ('hosting-token', 'gh', re.compile(r'(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})'), 'gh' + 'p_' + 'Z9' * 20),
    ('private-key', 'begin ', re.compile(r'-----BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----'), '-----BEGIN ' + 'RSA PRI' + 'VATE KEY-----'),
    ('cloud-access-key', 'akia', re.compile(r'(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])'), 'AK' + 'IA' + 'Q2' * 8),
    ('chat-token', 'xox', re.compile(r'(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}', re.I), 'xo' + 'xb-' + 'T4' * 12),
    ('map-key', 'aiza', re.compile(r'(?<![A-Za-z0-9])AIza[0-9A-Za-z_\-]{35}(?![A-Za-z0-9_\-])'), 'AI' + 'za' + 'Sy' * 17 + 'S'),
    ('package-token', 'npm_', re.compile(r'(?<![A-Za-z0-9])npm_[A-Za-z0-9]{20,}'), 'np' + 'm_' + 'c3' * 16),
    ('provider-key', '.', re.compile(r'(?<![0-9A-Za-z])[0-9a-f]{32}\.[A-Za-z0-9]{16}(?![0-9A-Za-z])'), '0f' * 16 + '.' + 'aB' * 8),
)
PROSE = (
    'Run the task-runner-script-name-v2 check after the sketch panel is updated.',
    'Bea' + 'rer authentication is required: pass the token in the Authorization header.',
    'A note on the sk-learning examples and the ghp_ prefix; xoxb is a bot token type.',
    'def load_password():\n    return os.environ["APP_PASSWORD"]\n',
    'version = "1.0.3"\nsha = "0123456789abcdef0123456789abcdef.bin"\n',
)


class GateBroken(GateRefused):
    """The gate failed its own startup control; every scan refuses."""


class Gate:
    def __init__(self):
        problems = self.self_control()
        if problems:
            raise GateBroken('the outgoing gate failed its startup self-control: ' + '; '.join(problems))

    @staticmethod
    def self_control() -> list[str]:
        problems = []
        for name, _, pattern, probe in FAMILIES:
            found = {f for f, _, rx, _ in FAMILIES if rx.search(probe)}
            if found != {name}:
                problems.append(f'{name}: negative control {sorted(found)}')
            for prefix in ('token ', 'backup_', 'value-', 'key='):
                embedded = {f for f, _, rx, _ in FAMILIES if rx.search(prefix + probe + '\n')}
                if embedded != {name}:
                    problems.append(f'{name}: prefixed negative control {sorted(embedded)}')
        for sample in PROSE:
            hit = [f for f, _, rx, _ in FAMILIES if rx.search(sample)]
            if hit:
                problems.append(f'positive control refused by {hit}')
        return problems

    def text(self, data: str, label: str) -> list[str]:
        """Secret-shape findings in `data`. A finding names family and label, never the match."""
        try:
            lowered = data.lower()
            return [f'{label}: {name} shape' for name, literal, pattern, _ in FAMILIES if literal in lowered and pattern.search(data)]
        except Exception:
            return [f'{label}: the gate could not scan it']

    def blob(self, data: bytes, label: str, cap: int = core.FILE_CAP) -> list[str]:
        """File-content checks: size, UTF-8 text without NUL, and secret shapes."""
        findings = [f'{label}: over the size cap'] if len(data) > cap else []
        try:
            text = data.decode('utf-8')
        except UnicodeDecodeError:
            return findings + [f'{label}: not UTF-8 text']
        if '\x00' in text:
            findings.append(f'{label}: binary content')
        return findings + self.text(text, label)


class BrokenGate:
    """Stands in when the gate cannot be constructed: it refuses every scan with the reason."""

    def __init__(self, why: str):
        self.why = f'outgoing gate unavailable: {why}'

    def text(self, _data, label):
        return [f'{label}: {self.why}']

    blob = text
