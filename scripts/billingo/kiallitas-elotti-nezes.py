#!/usr/bin/env python3
"""Last look before billingo-hatralek-orszem issues a document (BILLORSZEMREFUND1223, 2026-12-23).

The issuing gate (kiallitasi-kapu.py) sorts rows by error class. It cannot see
that the payment behind an ELIGIBLE row was refunded since, or that a document
already exists. An issued document goes to NAV and cannot be taken back, so this
script looks at both, for ONE claimed row, right before the issue. It only reads
(its one write is its own report trace).

  after the claim (section 1.5), before the issue (section 2):
    python3 -I kiallitas-elotti-nezes.py --beallitas <file> --projekt aiam --id <billing_errors.id>

Last line of the output, and the exit code:
  KIALLITHATO {...}  0   may be issued, in this round, for exactly this row,
                         payment and gross; put "megjegyzes" on the document
  MEGALL {...}       10  refunded, disputed, a document exists or may exist: do not issue
  NEM MERT {...}     3   a source could not be read or was ambiguous: do not issue
  (2 = usage error; anything but 0 means: do not issue)
On 10 and 3 give the claim back and leave the row open.

"jelentes" says whether to report: "JELENTENDO", or "MAR JELENTVE" if the same
reason was already reported for this row. After the message has gone out:
    python3 -I kiallitas-elotti-nezes.py --beallitas <file> --jelentve <projekt> <id> <ok_kulcs>
An unreadable trace means JELENTENDO: rather twice than never.

Sources: Stripe is the primary one for refunds. The webhook rows can only stop
an issue; finding nothing there proves nothing.

  --beallitas <file> --proba <projekt> <pi_/cs_>  live read-only check of any payment,
                                                  never prints KIALLITHATO
  --self-test                                     fixtures, no network

The settings file lives outside the repo and holds names and paths only, never a
secret. Missing, unreadable or incomplete means NEM MERT. Its shape (made-up names):
  {"stripe_olvaso":   "/abszolut/ut/stripe-olvaso.sh",
   "billingo_olvaso": "/abszolut/ut/billingo-olvaso.sh",
   "supabase_olvaso": "/abszolut/ut/supabase-olvaso.sh",
   "nyom":            "/abszolut/ut/jelentett.json",
   "projektek": {"aiam": {"supabase_ref": "pelda-ref-1", "stripe_kulcsnev": "PELDA-KULCS-1"},
                 "mio":  {"supabase_ref": "pelda-ref-2", "stripe_kulcsnev": "PELDA-KULCS-2"}}}
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

PROJECTS = ('aiam', 'mio')  # both share one Billingo account, so both ledgers are always read
CLAIMED_BY = 'billingo-hatralek-orszem'
CLAIM_MINUTES = 30
BUDAPEST = ZoneInfo('Europe/Budapest')
UUID = re.compile(r'^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$')
PAYMENT = re.compile(r'^(pi|cs)_[A-Za-z0-9_]{4,200}$')
# No sub_: a subscription has many payments, so naming one does not tell whose document it is.
STRIPE_ID = re.compile(r'\b(?:pi|cs|in|ch|py)_[A-Za-z0-9_]{6,}')
# Not a document about money received; every other type counts.
NOT_A_DOCUMENT = {'draft', 'proforma', 'offer'}


class Unmeasured(Exception):
    """A source could not be read, or its answer is not usable."""

    def __init__(self, source, detail=''):
        super().__init__(f'{source}: {detail}')
        self.source = source


class Stop(Exception):
    """A measured reason not to issue."""

    def __init__(self, key, text):
        super().__init__(text)
        self.key = key


# ------------------------------------------------------------------ settings

def load_settings(path):
    """The settings file, complete, or Unmeasured. A missing project would silently
    skip its ledger, so both must be there, and must differ."""
    try:
        with open(path, encoding='utf-8') as fh:
            d = json.load(fh)
    except (OSError, ValueError) as e:
        raise Unmeasured('beallitas', type(e).__name__) from None
    if not isinstance(d, dict):
        raise Unmeasured('beallitas', 'nem JSON-objektum')
    for k in ('stripe_olvaso', 'billingo_olvaso', 'supabase_olvaso', 'nyom'):
        if not isinstance(d.get(k), str) or not os.path.isabs(d[k]):
            raise Unmeasured('beallitas', f'hianyzik vagy nem abszolut ut: {k}')
        if k != 'nyom' and not os.path.isfile(d[k]):
            raise Unmeasured('beallitas', f'nincs ilyen fajl: {k}')
    projects = d.get('projektek')
    if not isinstance(projects, dict) or set(projects) != set(PROJECTS):
        raise Unmeasured('beallitas', 'a projektek listaja nem teljes')
    for k in ('supabase_ref', 'stripe_kulcsnev'):
        values = [v.get(k) if isinstance(v, dict) else None for v in projects.values()]
        if not all(isinstance(v, str) and v.strip() for v in values) or len(set(values)) != len(values):
            raise Unmeasured('beallitas', f'hianyzik vagy ismetlodik: {k}')
    return d


# ---------------------------------------------------------------- live reads

def run_json(source, argv):
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise Unmeasured(source, type(e).__name__) from None
    if p.returncode != 0:
        raise Unmeasured(source, f'kilepesi kod {p.returncode}')
    i = p.stdout.find('{')
    try:
        data = json.loads(p.stdout[i:]) if i >= 0 else None
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise Unmeasured(source, 'nincs JSON a valaszban')
    if data.get('error'):
        err = data['error']
        raise Unmeasured(source, str(err.get('code') if isinstance(err, dict) else 'hiba'))
    return data


class Live:
    """The three read-only sources. Tests replace this object."""

    def __init__(self, project, settings):
        self.project = project
        self.cfg = settings

    def stripe(self, path, *params):
        args = [a for p in params for a in ('-d', p)]
        return run_json('stripe', ['sh', self.cfg['stripe_olvaso'],
                                   self.cfg['projektek'][self.project]['stripe_kulcsnev'], 'get', path, *args])

    def sql(self, project, query):
        d = run_json(f'supabase-{project}', ['bash', self.cfg['supabase_olvaso'],
                      self.cfg['projektek'][project]['supabase_ref'], query, '--read-only'])
        if not isinstance(d.get('rows'), list):
            raise Unmeasured(f'supabase-{project}', 'nincs rows mezo')
        return d['rows']

    def billingo(self, *args):
        return run_json('billingo', ['sh', self.cfg['billingo_olvaso'],
                                     'billingo', 'list_documents', '--per_page', '100', *args])

    def now(self):
        return datetime.now(BUDAPEST)


# ------------------------------------------------------------------- helpers

def listing(d, source):
    """A complete Stripe list, or Unmeasured: a cut-off list must not read as 'nothing found'."""
    if not isinstance(d.get('data'), list) or d.get('has_more') is not False:
        raise Unmeasured(source, 'csonka vagy hibas lista')
    return d['data']


def all_documents(src, *args):
    """Every page of a Billingo listing, with the count checked against its own total."""
    out, page = [], 1
    while True:
        d = src.billingo(*args, '--page', str(page))
        rows, total, last = d.get('data'), d.get('total'), d.get('last_page')
        if not isinstance(rows, list) or type(total) is not int or type(last) is not int:
            raise Unmeasured('billingo', 'hibas lista')
        out += rows
        if page >= last:
            break
        page += 1
        if page > 20:
            raise Unmeasured('billingo', 'tul sok oldal')
    if len(out) != total:
        raise Unmeasured('billingo', f'csonka lista ({len(out)}/{total})')
    for doc in out:
        if type(doc.get('id')) is not int or 'comment' not in doc or 'cancelled' not in doc \
                or not isinstance(doc.get('gross_total'), (int, float)):
            raise Unmeasured('billingo', 'hianyos bizonylat-sor')
    return out


def resolve_payment(src, pid):
    """pi_/cs_ -> the PaymentIntent and every Stripe id that belongs to it."""
    ids = {pid}
    if pid.startswith('cs_'):
        s = src.stripe(f'/v1/checkout/sessions/{pid}')
        if s.get('payment_status') != 'paid':
            raise Stop('NEM_FIZETETT', f"a session allapota: {s.get('payment_status')}")
        pi, invoice = s.get('payment_intent'), s.get('invoice')
        if not pi:
            # a subscription session has no payment of its own: it hangs on the invoice
            if not invoice:
                raise Unmeasured('stripe', 'a sessionnek nincs se fizetese, se szamlaja')
            paid = [x for x in listing(src.stripe('/v1/invoice_payments', f'invoice={invoice}', 'limit=100'), 'stripe')
                    if x.get('status') == 'paid']
            found = {(x.get('payment') or {}).get('payment_intent') for x in paid}
            if len(paid) != 1 or None in found:
                raise Unmeasured('stripe', f'a szamlahoz nem pontosan egy fizetes tartozik ({len(paid)})')
            pi = found.pop()
        if invoice:
            ids.add(invoice)
    else:
        pi = pid
    if not isinstance(pi, str) or not PAYMENT.match(pi) or not pi.startswith('pi_'):
        raise Unmeasured('stripe', 'nem hasznalhato fizetes-azonosito')
    ids.add(pi)
    return pi, ids


def subscription_sessions(src, invoices):
    """The Checkout session behind a subscription's first invoice. Stripe does not find it
    by payment, and without it a document that names the session looks like someone else's."""
    found = []
    for i in sorted(invoices):
        d = src.stripe(f'/v1/invoices/{i}')
        if d.get('id') != i:
            raise Unmeasured('stripe', 'mas szamla jott vissza')
        sub = ((d.get('parent') or {}).get('subscription_details') or {}).get('subscription') or d.get('subscription')
        if sub:
            rows = listing(src.stripe('/v1/checkout/sessions', f'subscription={sub}', 'limit=100'), 'stripe')
            found += [s['id'] for s in rows if s.get('invoice') == i]
    return found


def check_payment(src, pi, ids):
    """Raises Stop on any refund or dispute. Returns gross (HUF), payment day, session ids."""
    with ThreadPoolExecutor(4) as ex:
        f_pi = ex.submit(src.stripe, f'/v1/payment_intents/{pi}', 'expand[]=latest_charge')
        f_ref = ex.submit(src.stripe, '/v1/refunds', f'payment_intent={pi}', 'limit=100')
        f_ses = ex.submit(src.stripe, '/v1/checkout/sessions', f'payment_intent={pi}', 'limit=100')
        f_inv = ex.submit(src.stripe, '/v1/invoice_payments', 'payment[type]=payment_intent',
                          f'payment[payment_intent]={pi}', 'limit=100')
        p, refunds = f_pi.result(), listing(f_ref.result(), 'stripe')
        sessions, inv = listing(f_ses.result(), 'stripe'), listing(f_inv.result(), 'stripe')
    if p.get('id') != pi:
        raise Unmeasured('stripe', 'mas fizetes jott vissza')
    if p.get('status') != 'succeeded':
        raise Stop('NEM_FIZETETT', f"a fizetes allapota: {p.get('status')}")
    c = p.get('latest_charge')
    if not isinstance(c, dict) or type(c.get('amount_refunded')) is not int \
            or type(c.get('disputed')) is not bool or type(c.get('refunded')) is not bool \
            or type(c.get('amount')) is not int or type(c.get('created')) is not int:
        raise Unmeasured('stripe', 'hianyos terheles')
    alive = [r for r in refunds if r.get('status') not in ('failed', 'canceled')]
    if c['refunded'] or c['amount_refunded'] > 0 or alive:
        full = c['refunded'] or c['amount_refunded'] >= c['amount']
        raise Stop('VISSZATERITVE' if full else 'RESZBEN_VISSZATERITVE',
                   f"visszateritve {c['amount_refunded'] / 100:g} / {c['amount'] / 100:g}")
    if c['disputed']:
        raise Stop('VITATOTT', 'a fizetest a vevo bankja vitatja')
    if c.get('currency') != 'huf':
        raise Stop('DEVIZA', f"a fizetes devizaja: {c.get('currency')}")
    if c['amount'] != p.get('amount_received') or c['amount'] <= 0 or c['amount'] % 100:
        raise Unmeasured('stripe', 'az osszeg nem egyertelmu')
    invoices = {x['invoice'] for x in inv if x.get('invoice')}
    session_ids = list(dict.fromkeys([s['id'] for s in sessions] + subscription_sessions(src, invoices)))
    ids |= {c['id'], *session_ids, *invoices}
    if len(session_ids) > 1:
        raise Unmeasured('stripe', 'tobb session egy fizeteshez')
    day = datetime.fromtimestamp(c['created'], BUDAPEST).date()
    return c['amount'] // 100, day, session_ids


def check_webhook_rows(src, project, ids):
    """Second source: may stop an issue, never clears one."""
    names = "','".join(sorted(ids))
    rows = src.sql(project, "SELECT count(event_type) AS n FROM stripe_webhook_events "
                            "WHERE event_type='charge.refunded' AND EXISTS "
                            f"(SELECT 1 FROM unnest(ARRAY['{names}']) x WHERE strpos(result::text, x) > 0)")
    if len(rows) != 1 or type(rows[0].get('n')) is not int:
        raise Unmeasured(f'supabase-{project}', 'hibas webhook-szamlalo')
    if rows[0]['n']:
        raise Stop('VISSZATERITVE_WEBHOOK', 'a webhook-sorok szerint volt visszaterites')


def check_documents(src, ids, gross, day):
    """Raises Stop if a document exists for this payment, or one that cannot be told apart from it."""
    query = ('SELECT billingo_document_id AS doc, document_number AS szam, '
             'stripe_payment_id AS pi, stripe_session_id AS cs, stripe_invoice_id AS inv '
             'FROM invoices WHERE billingo_document_id IS NOT NULL OR document_number IS NOT NULL')
    wanted = sorted(i for i in ids if i.startswith(('pi_', 'cs_')))
    until = src.now().date()
    with ThreadPoolExecutor(6) as ex:
        f_sql = [ex.submit(src.sql, p, query) for p in PROJECTS]
        f_ref = [ex.submit(all_documents, src, '--query', i) for i in wanted]
        f_day = ex.submit(all_documents, src, '--start_date', str(day - timedelta(days=1)),
                          '--end_date', str(until + timedelta(days=1)))
        ledger = [r for f in f_sql for r in f.result()]
        by_ref = [d for f in f_ref for d in f.result()]
        by_day = f_day.result()
    if not ledger:
        raise Unmeasured('supabase', 'az invoices tabla uresnek latszik')

    owner = set()  # documents proven to belong to another payment
    for r in ledger:
        mine = {r.get('pi'), r.get('cs'), r.get('inv')} - {None, ''}
        if mine & ids:
            raise Stop('VAN_BIZONYLAT', f"az invoices tablaban mar van: {r.get('szam') or r.get('doc')}")
        if mine and r.get('doc') is not None:
            owner.add(int(r['doc']))

    for d in by_ref + by_day:
        if set(STRIPE_ID.findall(d['comment'] or '')) & ids:
            raise Stop('VAN_BIZONYLAT', f"a Billingoban mar van: {d.get('invoice_number') or d['id']}")
    unclear = [d for d in by_day
               if d.get('type') not in NOT_A_DOCUMENT and abs(d['gross_total'] - gross) < 1
               and d['id'] not in owner and not STRIPE_ID.search(d['comment'] or '')]
    if unclear:
        names = ', '.join(str(d.get('invoice_number') or d['id']) for d in unclear[:5])
        raise Stop('LEHET_HOGY_VAN_BIZONYLAT', f'azonos brutto, mas fizeteshez nem kotheto: {names}')


def load_gate():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'kiallitasi-kapu.py')
    spec = importlib.util.spec_from_file_location('kiallitasi_kapu', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_row(src, project, rid):
    """The claimed row itself, re-read: open, ours, fresh, and still ELIGIBLE at the gate."""
    rows = src.sql(project, "SELECT id, stripe_payment_id, error_message, context, resolved, issuing_by, "
                            "EXTRACT(EPOCH FROM (now() - issuing_started_at))::int AS claim_mp "
                            f"FROM billing_errors WHERE id='{rid}'")
    if len(rows) != 1:
        raise Unmeasured(f'supabase-{project}', f'a hibasor nem olvashato ({len(rows)} talalat)')
    r = rows[0]
    if r.get('resolved') is not False:
        raise Stop('MAR_LEZART', 'a hibasor mar nincs nyitva')
    age = r.get('claim_mp')
    if r.get('issuing_by') != CLAIMED_BY or type(age) is not int or not 0 <= age < CLAIM_MINUTES * 60:
        raise Stop('NINCS_CLAIM', 'a sorra nincs elo, sajat claim')
    verdict, reason = load_gate().classify(r)
    if verdict != 'ELIGIBLE':
        raise Stop('KAPU', reason)
    return r


def expected_gross(row):
    """The amount the failed issue recorded, if it did (forints)."""
    ctx = row.get('context') or {}
    if isinstance(ctx, str):
        ctx = json.loads(ctx)
    value = ctx.get('amount')
    return None if value in (None, '') else float(value)


def look(src, project, pid, row=None):
    # it goes into a Stripe path and an SQL text, so its shape is checked before the first read
    if not isinstance(pid, str) or not PAYMENT.fullmatch(pid):
        raise Unmeasured('hibasor', 'nem hasznalhato fizetes-azonosito')
    pi, ids = resolve_payment(src, pid)
    gross, day, sessions = check_payment(src, pi, ids)
    check_webhook_rows(src, project, ids)
    if row is not None:
        try:
            want = expected_gross(row)
        except (ValueError, TypeError, AttributeError):
            raise Unmeasured('hibasor', 'olvashatatlan osszeg') from None
        if want is not None and want != gross:
            raise Stop('ELTERO_OSSZEG', f'hibasor {want:g}, Stripe {gross}')
    check_documents(src, ids, gross, day)
    # the refund may have arrived while the documents were being read
    check_payment(src, pi, ids)
    return {'fizetes': pi, 'brutto': gross, 'fizetes_napja': str(day),
            'megjegyzes': 'Stripe ref: ' + (sessions[0] if sessions else pid)}


# --------------------------------------------------------------- report trace

def read_trace(path):
    """{} if there is no trace yet, None if it cannot be read."""
    try:
        with open(path, encoding='utf-8') as fh:
            d = json.load(fh)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        return None
    return d if isinstance(d, dict) else None


def reported(path, project, rid, key):
    d = read_trace(path)
    keys = d.get(f'{project}:{rid}') if d is not None else None
    return isinstance(keys, dict) and key in keys


def mark_reported(path, project, rid, key, when):
    d = read_trace(path)
    if d is None:  # keep the damaged file for a look, start a new one
        os.replace(path, path + '.serult')
        d = {}
    keys = d.get(f'{project}:{rid}')
    d[f'{project}:{rid}'] = {**(keys if isinstance(keys, dict) else {}), key: when}
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
    with os.fdopen(fd, 'w', encoding='utf-8') as fh:
        json.dump(d, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


# ----------------------------------------------------------------------- run

def decide(src, project, pid=None, rid=None):
    """-> (word, exit code, payload). Anything unexpected is NEM MERT, never a clearance."""
    head = {'projekt': project, **({'hibasor': rid} if rid else {'proba': pid})}
    try:
        row = read_row(src, project, rid) if rid else None
        result = look(src, project, row['stripe_payment_id'] if row else pid, row)
    except Stop as e:
        return 'MEGALL', 10, {**head, 'ok_kulcs': e.key, 'ok': str(e)}
    except Unmeasured as e:
        return 'NEM MERT', 3, {**head, 'ok_kulcs': f'NEM_MERT_{e.source}', 'ok': str(e)}
    except Exception as e:  # noqa: BLE001 -- fail closed on any surprise in a source's shape
        return 'NEM MERT', 3, {**head, 'ok_kulcs': 'NEM_MERT_varatlan', 'ok': type(e).__name__}
    if not rid:
        return 'PROBA: NINCS AKADALY', 11, {**head, **result}
    return 'KIALLITHATO', 0, {**head, **result}


def finish(word, code, out, trace=None):
    if code and out.get('hibasor'):
        seen = trace and reported(trace, out['projekt'], out['hibasor'], out['ok_kulcs'])
        out['jelentes'] = 'MAR JELENTVE' if seen else 'JELENTENDO'
    print(word, json.dumps(out, ensure_ascii=False))
    return code


def main(argv):
    a = argv[1:]
    if a == ['--self-test']:
        return self_test()
    path, a = (a[1], a[2:]) if len(a) > 2 and a[0] == '--beallitas' else (None, a)
    mark = len(a) == 4 and a[0] == '--jelentve' and a[1] in PROJECTS and UUID.match(a[2]) and a[3]
    probe = len(a) == 3 and a[0] == '--proba' and a[1] in PROJECTS and PAYMENT.match(a[2])
    issue = len(a) == 4 and a[0] == '--projekt' and a[1] in PROJECTS and a[2] == '--id' and UUID.match(a[3])
    if not (mark or probe or issue):
        print(__doc__)
        return 2
    head = {'projekt': a[1], **({'proba': a[2]} if probe else {'hibasor': a[2] if mark else a[3]})}
    try:
        if not path:
            raise Unmeasured('beallitas', 'nincs megadva (--beallitas)')
        cfg = load_settings(path)
    except Unmeasured as e:
        return finish('NEM MERT', 3, {**head, 'ok_kulcs': f'NEM_MERT_{e.source}', 'ok': str(e)})
    if mark:
        mark_reported(cfg['nyom'], a[1], a[2], a[3], datetime.now(BUDAPEST).isoformat(timespec='seconds'))
        ok = reported(cfg['nyom'], a[1], a[2], a[3])
        print('JELENTVE' if ok else 'A NYOM NEM OLVASHATO VISSZA')
        return 0 if ok else 3
    src = Live(a[1], cfg)
    if probe:
        return finish(*decide(src, a[1], pid=a[2]))
    return finish(*decide(src, a[1], rid=a[3]), trace=cfg['nyom'])


# ----------------------------------------------------------------- self-test

RID = '00000000-0000-0000-0000-000000000001'


class Fake:
    """One payable one-off purchase, 9 525 Ft; a case changes one thing in it."""

    def __init__(self, **over):
        self.row = {'id': RID, 'stripe_payment_id': 'pi_mine01', 'resolved': False, 'issuing_by': CLAIMED_BY,
                    'claim_mp': 5, 'error_message': 'Billingo exception: x', 'context': {'amount': 9525}}
        self.charge = {'id': 'ch_mine01', 'amount': 952500, 'amount_refunded': 0, 'refunded': False,
                       'disputed': False, 'currency': 'huf', 'created': 1797700000}
        self.pi = {'id': 'pi_mine01', 'status': 'succeeded', 'amount_received': 952500}
        self.refunds, self.more = [], False
        self.sessions = [{'id': 'cs_mine01'}]
        self.session = {'payment_status': 'paid', 'payment_intent': 'pi_mine01', 'invoice': None}
        self.payments = [{'status': 'paid', 'invoice': 'in_mine01', 'payment': {'payment_intent': 'pi_mine01'}}]
        self.sub_sessions = [{'id': 'cs_renewal1', 'invoice': 'in_other01'}]
        self.webhook = 0
        self.ledger = [{'doc': 1, 'szam': 'A-1', 'pi': 'pi_other1', 'cs': None, 'inv': None}]
        self.docs = [self.doc(1), self.doc(2, comment='Stripe ref: cs_other1'), self.doc(3, gross_total=100)]
        self.by_ref, self.total_off, self.fail = [], 0, None
        self.late_refund, self.pi_reads = False, 0
        self.__dict__.update(over)

    @staticmethod
    def doc(i, **over):
        return {'id': i, 'invoice_number': f'A-{i}', 'type': 'receipt', 'gross_total': 9525,
                'cancelled': False, 'comment': '', 'invoice_date': '2026-12-19', **over}

    def stripe(self, path, *params):
        if self.fail == 'stripe':
            raise Unmeasured('stripe', 'x')
        if path.startswith('/v1/checkout/sessions/'):
            return self.session
        if path.startswith('/v1/invoices/'):
            return {'id': path.rsplit('/', 1)[1], 'parent': {'subscription_details': {'subscription': 'sub_mine01'}}}
        if path == '/v1/checkout/sessions' and params[0].startswith('subscription='):
            return {'data': self.sub_sessions, 'has_more': False}
        if path == '/v1/checkout/sessions':
            return {'data': self.sessions, 'has_more': False}
        if path == '/v1/refunds':
            return {'data': self.refunds, 'has_more': self.more}
        if path == '/v1/invoice_payments':
            return {'data': self.payments, 'has_more': False}
        self.pi_reads += 1
        late = {'amount_refunded': 952500, 'refunded': True} if self.late_refund and self.pi_reads > 1 else {}
        return {**self.pi, 'latest_charge': {**self.charge, **late}}

    def sql(self, project, query):
        if self.fail == f'supabase-{project}' and 'billing_errors' not in query:
            raise Unmeasured(self.fail, 'x')
        if 'billing_errors' in query:
            return [self.row]
        if 'stripe_webhook_events' in query:
            return [{'n': self.webhook}]
        return self.ledger if project == 'aiam' else []

    def billingo(self, *args):
        if self.fail == 'billingo':
            raise Unmeasured('billingo', 'x')
        if '--query' in args:
            rows = self.by_ref
        else:
            start, end = (args[args.index(k) + 1] for k in ('--start_date', '--end_date'))
            rows = [d for d in self.docs if start <= d['invoice_date'] <= end]
        return {'data': rows, 'total': len(rows) + self.total_off, 'last_page': 1}

    def now(self):
        return datetime.fromtimestamp(1797800000, BUDAPEST)


def cases():
    base = Fake()

    def charge(**o):
        return {'charge': {**base.charge, **o}}

    def row(**o):
        return {'row': {**base.row, **o}}

    sub = {'payment_status': 'paid', 'payment_intent': None, 'invoice': 'in_mine01'}
    ok, stop, blind = 'KIALLITHATO', 'MEGALL', 'NEM MERT'
    return [
        ('tiszta', {}, ok, None),
        ('session-azonosito', row(stripe_payment_id='cs_mine01'), ok, None),
        ('elofizeteses session', {**row(stripe_payment_id='cs_mine01'), 'session': sub}, ok, None),
        ('session nelkuli fizetes', {'sessions': []}, ok, None),
        ('sikertelen visszaterites', {'refunds': [{'status': 'failed'}]}, ok, None),
        ('nincs osszeg a hibasorban', row(context={}), ok, None),
        ('teljes visszaterites', charge(amount_refunded=952500, refunded=True), stop, 'VISSZATERITVE'),
        ('reszleges visszaterites', charge(amount_refunded=100), stop, 'RESZBEN_VISSZATERITVE'),
        ('fuggo visszaterites', {'refunds': [{'status': 'pending'}]}, stop, 'RESZBEN_VISSZATERITVE'),
        ('kozben erkezo visszaterites', {'late_refund': True}, stop, 'VISSZATERITVE'),
        ('vitatott', charge(disputed=True), stop, 'VITATOTT'),
        ('nem sikeres fizetes', {'pi': {**base.pi, 'status': 'canceled'}}, stop, 'NEM_FIZETETT'),
        ('nem fizetett session', {**row(stripe_payment_id='cs_mine01'), 'session': {**sub, 'payment_status': 'unpaid'}},
         stop, 'NEM_FIZETETT'),
        ('deviza', charge(currency='eur'), stop, 'DEVIZA'),
        ('webhook szerint visszateritve', {'webhook': 1}, stop, 'VISSZATERITVE_WEBHOOK'),
        ('eltero osszeg', row(context={'amount': 952500}), stop, 'ELTERO_OSSZEG'),
        ('mar lezart', row(resolved=True), stop, 'MAR_LEZART'),
        ('mas claimje', row(issuing_by='billing-retry-worker'), stop, 'NINCS_CLAIM'),
        ('lejart claim', row(claim_mp=1800), stop, 'NINCS_CLAIM'),
        ('a kapun nem jut at', row(error_message='Refund received for payment'), stop, 'KAPU'),
        ('invoices: fizetes', {'ledger': [{'doc': 9, 'szam': 'A-9', 'pi': 'pi_mine01'}]}, stop, 'VAN_BIZONYLAT'),
        ('invoices: session', {'ledger': [{'doc': 9, 'szam': 'A-9', 'cs': 'cs_mine01'}]}, stop, 'VAN_BIZONYLAT'),
        ('invoices: Stripe-szamla', {'ledger': [{'doc': 9, 'szam': 'A-9', 'inv': 'in_mine01'}]}, stop, 'VAN_BIZONYLAT'),
        ('megjegyzes szerint megvan', {'by_ref': [Fake.doc(9, comment='Stripe ref: cs_mine01', gross_total=1)]},
         stop, 'VAN_BIZONYLAT'),
        ('elofizetes: a bizonylat a sessiont nevezi meg',
         {'sessions': [], 'sub_sessions': [{'id': 'cs_first01', 'invoice': 'in_mine01'}],
          'docs': [Fake.doc(9, comment='Stripe ref: cs_first01')]}, stop, 'VAN_BIZONYLAT'),
        ('sztornozott sajat bizonylat', {'by_ref': [Fake.doc(9, comment='Stripe ref: pi_mine01', cancelled=True)]},
         stop, 'VAN_BIZONYLAT'),
        # an empty comment search proves nothing: only one-off purchases carry the Stripe ref
        ('nulla talalat, de egy sajat bizonylat megjegyzes nelkul',
         {'sessions': [], 'by_ref': [], 'docs': [Fake.doc(1), Fake.doc(9)]}, stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        ('azonos brutto, csak elofizetes a megjegyzesben',
         {'docs': [Fake.doc(9, comment='sub_barmelyik1')]}, stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        ('elofizetes es masik fizetes a megjegyzesben',
         {'docs': [Fake.doc(9, comment='sub_barmelyik1, Stripe ref: pi_other1')]}, ok, None),
        ('azonos brutto, ures megjegyzes', {'docs': [Fake.doc(9)]}, stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        # paid 12-19, looked at 12-20: the listing must reach one day past both ends
        ('azonos brutto, a fizetes elotti napon', {'docs': [Fake.doc(9, invoice_date='2026-12-18')]},
         stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        ('azonos brutto, napokkal a fizetes utan', {'docs': [Fake.doc(9, invoice_date='2026-12-21')]},
         stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        ('azonos brutto, null megjegyzes', {'docs': [Fake.doc(9, comment=None)]}, stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        ('azonosito nelkuli invoices-sor nem ment fel',
         {'ledger': [{'doc': 9, 'szam': 'A-9'}], 'docs': [Fake.doc(9)]}, stop, 'LEHET_HOGY_VAN_BIZONYLAT'),
        ('dijbekero nem szamit', {'docs': [Fake.doc(9, type='proforma')]}, ok, None),
        ('Stripe olvashatatlan', {'fail': 'stripe'}, blind, 'NEM_MERT_stripe'),
        ('Billingo olvashatatlan', {'fail': 'billingo'}, blind, 'NEM_MERT_billingo'),
        ('aiam adatbazis olvashatatlan', {'fail': 'supabase-aiam'}, blind, 'NEM_MERT_supabase-aiam'),
        ('mio adatbazis olvashatatlan', {'fail': 'supabase-mio'}, blind, 'NEM_MERT_supabase-mio'),
        ('csonka visszaterites-lista', {'more': True}, blind, 'NEM_MERT_stripe'),
        ('csonka Billingo-lista', {'total_off': 1}, blind, 'NEM_MERT_billingo'),
        ('ures invoices tabla', {'ledger': []}, blind, 'NEM_MERT_supabase'),
        ('ket session', {'sessions': [{'id': 'cs_mine01'}, {'id': 'cs_mine02'}]}, blind, 'NEM_MERT_stripe'),
        ('elofizetes ket fizetessel', {**row(stripe_payment_id='cs_mine01'), 'session': sub,
                                       'payments': base.payments * 2}, blind, 'NEM_MERT_stripe'),
        ('hianyzo visszaterites-mezo', charge(amount_refunded=None), blind, 'NEM_MERT_stripe'),
        ('hibas alaku session-azonosito', row(stripe_payment_id="cs_mine01'x"), blind, 'NEM_MERT_hibasor'),
        ('hibas alaku fizetes-azonosito', row(stripe_payment_id='pi_mine01/x'), blind, 'NEM_MERT_hibasor'),
        ('olvashatatlan osszeg', row(context={'amount': 'x'}), blind, 'NEM_MERT_hibasor'),
        ('varatlan alak', {'sessions': [{}]}, blind, 'NEM_MERT_varatlan'),
    ]


def self_test():
    bad = 0
    for name, over, word, key in cases():
        got, code, out = decide(Fake(**over), 'aiam', rid=RID)
        good = got == word and out.get('ok_kulcs') == key and (code == 0) == (word == 'KIALLITHATO')
        if word == 'KIALLITHATO':
            ref = 'pi_mine01' if name == 'session nelkuli fizetes' else 'cs_mine01'
            good = good and out.get('hibasor') == RID and out.get('fizetes') == 'pi_mine01' \
                and out.get('brutto') == 9525 and out.get('megjegyzes') == f'Stripe ref: {ref}'
        bad += not good
        print('ok  ' if good else 'ROSSZ', name, '->', got, out.get('ok_kulcs') or '')
    got, code, _ = decide(Fake(), 'aiam', pid='pi_mine01')
    if code == 0 or got == 'KIALLITHATO':
        bad += 1
        print('ROSSZ a proba kiallithatot mond')
    with tempfile.TemporaryDirectory() as d:
        t = os.path.join(d, 'nyom.json')
        steps = [reported(t, 'aiam', RID, 'A') is False]
        mark_reported(t, 'aiam', RID, 'A', 'x')
        mark_reported(t, 'aiam', RID, 'B', 'x')
        steps += [reported(t, 'aiam', RID, 'A'), reported(t, 'aiam', RID, 'B'),
                  not reported(t, 'aiam', RID, 'C'), not reported(t, 'mio', RID, 'A')]
        with open(t, 'w', encoding='utf-8') as fh:
            fh.write('{serult')
        steps.append(not reported(t, 'aiam', RID, 'A'))
        mark_reported(t, 'aiam', RID, 'A', 'x')
        steps += [reported(t, 'aiam', RID, 'A'), os.path.exists(t + '.serult')]
        if not all(steps):
            bad += 1
            print('ROSSZ nyom', steps)
    print('SELF-TEST', 'OK' if not bad else f'FAIL: {bad}')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
