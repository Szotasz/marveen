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

PREFIXES = ('token ', 'backup_', 'value-', 'key=')
CONTROL = 'startup control'
# (family, pattern, one (lowercase literal, runtime probe) pair per alternative of the pattern)
# The literal occurs in every match of its alternative. A scan applies the pattern only when one
# of its literals occurs in the lowercased text, so an alternative without its literal there would
# never be examined; each pair is therefore also what the startup control sends through the gate.
_SPECS = (
    ('bearer-token', re.compile(r'(?<![A-Za-z0-9])bearer[ \t]+[A-Za-z0-9\-._~+/]{20,}={0,2}', re.I),
     (('bearer', 'Bea' + 'rer ' + 'q7' * 16),)),
    ('api-key', re.compile(r'(?<![A-Za-z0-9])sk-(?:ant-|proj-|org-)?[A-Za-z0-9_\-]{20,}'),
     (('sk-', 's' + 'k-' + 'a1' * 20),)),
    ('hosting-token', re.compile(r'(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})'),
     (('gh', 'gh' + 'p_' + 'Z9' * 20), ('github_pat_', 'github_' + 'pat_' + 'A1' * 15))),
    ('private-key', re.compile(r'-----BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----'),
     (('begin', '-----BEGIN ' + 'RSA PRI' + 'VATE KEY-----'),
      ('begin', '-----BEGIN ' + 'OPENSSH PRI' + 'VATE KEY BLOCK-----'),
      ('begin', '-----BEGINPRI' + 'VATE KEY-----'))),
    ('cloud-access-key', re.compile(r'(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])'),
     (('akia', 'AK' + 'IA' + 'Q2' * 8), ('asia', 'AS' + 'IA' + 'Q2' * 8))),
    ('chat-token', re.compile(r'(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}', re.I),
     (('xox', 'xo' + 'xb-' + 'T4' * 12),)),
    ('map-key', re.compile(r'(?<![A-Za-z0-9])AIza[0-9A-Za-z_\-]{35}(?![A-Za-z0-9_\-])'),
     (('aiza', 'AI' + 'za' + 'Sy' * 17 + 'S'),)),
    ('package-token', re.compile(r'(?<![A-Za-z0-9])npm_[A-Za-z0-9]{20,}'),
     (('npm_', 'np' + 'm_' + 'c3' * 16),)),
    ('provider-key', re.compile(r'(?<![0-9A-Za-z])[0-9a-f]{32}\.[A-Za-z0-9]{16}(?![0-9A-Za-z])'),
     (('.', '0f' * 16 + '.' + 'aB' * 8),)),
)
# (family, [(lowercase literal, runtime probe) per alternative], pattern, probe of the first alternative)
FAMILIES = tuple((name, alternatives, pattern, alternatives[0][1]) for name, pattern, alternatives in _SPECS)
PROSE = (
    'Run the task-runner-script-name-v2 check after the sketch panel is updated.',
    'Bea' + 'rer authentication is required: pass the token in the Authorization header.',
    'A note on the sk-learning examples and the ghp_ prefix; xoxb is a bot token type.',
    'def load_password():\n    return os.environ["APP_PASSWORD"]\n',
    'version = "1.0.3"\nsha = "0123456789abcdef0123456789abcdef.bin"\n',
)


def _shapes(findings: list, label: str) -> list:
    """Families named by the secret-shape findings of one scan; anything else is no shape."""
    head, tail = label + ': ', ' shape'
    return [f[len(head):-len(tail)] for f in findings if f.startswith(head) and f.endswith(tail)]


class GateBroken(GateRefused):
    """The gate failed its own startup control; every scan refuses."""


class Gate:
    def __init__(self):
        problems = self.self_control()
        if problems:
            raise GateBroken('the outgoing gate failed its startup self-control: ' + '; '.join(problems))

    def self_control(self) -> list[str]:
        """Controls that go through the public scans, never through the bare patterns: every
        alternative of every family must be refused by exactly its own family, alone and with a
        separator prefix, as text and as file content; ordinary prose and code must pass."""
        problems = []
        for name, alternatives, _, _ in FAMILIES:
            for _, probe in alternatives:
                for text in (probe, *(prefix + probe + '\n' for prefix in PREFIXES)):
                    found = _shapes(self.text(text, CONTROL), CONTROL)
                    if found != [name]:
                        problems.append(f'{name}: negative control {found}')
                    found = _shapes(self.blob(text.encode(), CONTROL), CONTROL)
                    if found != [name]:
                        problems.append(f'{name}: file negative control {found}')
        for sample in PROSE:
            if self.text(sample, CONTROL) or self.blob(sample.encode(), CONTROL):
                problems.append('positive control refused')
        return problems

    def text(self, data: str, label: str) -> list[str]:
        """Secret-shape findings in `data`. A finding names family and label, never the match."""
        try:
            lowered = data.lower()
            return [f'{label}: {name} shape' for name, alternatives, pattern, _ in FAMILIES
                    if any(literal in lowered for literal, _ in alternatives) and pattern.search(data)]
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
