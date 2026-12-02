#!/usr/bin/env python3
"""Test the text/plain twin of an --html letter in scripts/support-mail/send.py.

Measured 2026-12-01 (amavis/SpamAssassin): an --html letter whose text part was the
one-line stub "A levél HTML formátumú..." scored MPART_ALT_DIFF, because the two
alternatives differ. The text part is now built from the HTML (html_to_text).

The test does not send anything: it takes html_to_text out of the source with ast
and runs it alone (send.py's import pulls in lib and the mail gates).

Run:  python3 scripts/__tests__/support-mail-html-text.test.py
"""
import ast, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SEND = os.path.join(ROOT, 'scripts', 'support-mail', 'send.py')
FAILS = []


def check(name, cond, detail=''):
    print(('PASS  ' if cond else 'FAIL  ') + name + (('  -- ' + detail) if detail and not cond else ''))
    if not cond:
        FAILS.append(name)


def main():
    src = open(SEND, encoding='utf-8').read()
    tree = ast.parse(src)
    fn = next((n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'html_to_text'), None)
    check('send.py defines html_to_text', fn is not None)
    if fn is None:
        return
    ns = {}
    exec(compile(ast.Module(body=[fn], type_ignores=[]), SEND, 'exec'), ns)
    html_to_text = ns['html_to_text']

    html = ('<div><div>Számlaőr</div><p>7 megállapítás &amp; teendő.</p>'
            '<table><tr><th>Típus</th><th>Bizonylat</th></tr>'
            '<tr><td>Elírás</td><td>SZA12686/2026<br><span>2026.11.03.</span></td></tr></table></div>')
    txt = html_to_text(html)
    lines = txt.splitlines()
    check('no tag survives', '<' not in txt and '>' not in txt, txt)
    check('entities are decoded', '7 megállapítás & teendő.' in lines, txt)
    check('a table row is one line, cells apart', any(l.startswith('Elírás') and 'SZA12686/2026' in l for l in lines), txt)
    check('<br> breaks the line', '2026.11.03.' in lines, txt)
    check('no empty lines', all(l.strip() for l in lines), txt)
    check('empty HTML gives empty text (the stub then stays the fallback)', html_to_text('<div></div>') == '')

    # A full document: <head>, <style> and <script> content never reaches the text part.
    doc = ('<html><head><title>Számla</title><style>body{font-family:Arial}</style></head>'
           '<body><script type="text/javascript">var x = 1;</script><p>Szia!</p>'
           '<STYLE media="all">\n p { color: red }\n</STYLE></body></html>')
    dtxt = html_to_text(doc)
    check('head, style and script content is dropped', dtxt == 'Szia!', repr(dtxt))

    # Links keep their target when the visible text is something else.
    ltxt = html_to_text('<p>A számla <a class="btn" href="https://example.com/dl?a=1&amp;b=2">'
                        '<b>ide kattintva</b></a> tölthető le.</p>')
    check('a link keeps its target as "text (url)"',
          ltxt == 'A számla ide kattintva (https://example.com/dl?a=1&b=2) tölthető le.', repr(ltxt))
    check('a link whose text is its url is not doubled',
          html_to_text('<a href="https://example.com">https://example.com</a>') == 'https://example.com')
    check('a mailto link showing the address is not doubled',
          html_to_text("<a href='mailto:info@example.com'>info@example.com</a>") == 'info@example.com')
    check('an in-page anchor adds nothing', html_to_text('<a href="#top">Fel</a>') == 'Fel')

    # The --html branch uses it, with the old stub only as a fallback.
    check('the --html branch sets the text part from html_to_text',
          'msg.set_content(html_to_text(body) or ' in src)


if __name__ == '__main__':
    main()
    sys.exit(1 if FAILS else 0)
