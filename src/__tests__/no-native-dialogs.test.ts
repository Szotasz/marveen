// The dashboard's pages ask and tell in their own dialog (confirmDialog in app.js, askConfirm in
// operator.js) and in toasts, never in the browser's alert(), confirm() or prompt(). A native dialog
// carries the host name as its title, freezes the page, and knows two buttons only: the fleet's red
// button had to make "Cancel" mean "freeze". They were replaced one by one, and new ones came in
// meanwhile, so this test reads every page and script under web/ and names each native call it finds.
//
// The scripts are parsed, not searched: a comment or a text that mentions confirm() is not a call.
// Known limit: a native dialog reached through a plain alias (const ask = confirm) is not followed.
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'parse5'
import ts from 'typescript'

const WEB = new URL('../../web/', import.meta.url)
const NATIVE = new Set(['alert', 'confirm', 'prompt'])
const GLOBALS = new Set(['window', 'globalThis', 'self', 'top', 'parent'])
// An inline handler inside markup that a script builds: '<button onclick="confirm(...)">'.
const INLINE = /\bon[a-z]+\s*=\s*(?:\\?["'])?[^>]*?(?<![\w.$])(?:(?:window|globalThis|self|top|parent)\s*\.\s*)?(alert|confirm|prompt)\s*\(/i

interface Finding { line: number; name: string }

function inScript(code: string, firstLine = 1): Finding[] {
  const file = ts.createSourceFile('page.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found: Finding[] = []
  const add = (node: ts.Node, name: string) =>
    found.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + firstLine, name })
  const isGlobal = (e: ts.Expression) => ts.isIdentifier(e) && GLOBALS.has(e.text)
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      let callee: ts.Expression = node.expression
      while (ts.isParenthesizedExpression(callee)) callee = callee.expression
      if (ts.isIdentifier(callee) && NATIVE.has(callee.text)) add(node, callee.text)
    } else if (ts.isPropertyAccessExpression(node)) {
      if (isGlobal(node.expression) && NATIVE.has(node.name.text)) add(node, node.name.text)
    } else if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression
      if (isGlobal(node.expression) && ts.isStringLiteralLike(key) && NATIVE.has(key.text)) add(node, key.text)
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const inline = INLINE.exec(node.text)
      if (inline) add(node, inline[1])
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

interface HtmlNode {
  nodeName: string
  value?: string
  attrs?: { name: string; value: string }[]
  childNodes?: HtmlNode[]
  sourceCodeLocation?: { startLine: number } | null
}

function inPage(html: string): Finding[] {
  const found: Finding[] = []
  const visit = (node: HtmlNode): void => {
    const line = node.sourceCodeLocation?.startLine ?? 1
    for (const a of node.attrs ?? []) {
      const code = a.name.startsWith('on') ? a.value : /^\s*javascript:/i.test(a.value) ? a.value.replace(/^\s*javascript:/i, '') : ''
      if (code) found.push(...inScript(code).map((f) => ({ ...f, line })))
    }
    if (node.nodeName === 'script') {
      for (const c of node.childNodes ?? []) found.push(...inScript(c.value ?? '', c.sourceCodeLocation?.startLine ?? line))
    }
    for (const c of node.childNodes ?? []) visit(c)
  }
  visit(parse(html, { sourceCodeLocationInfo: true }) as unknown as HtmlNode)
  return found
}

// The libraries in web/vendor/ are other people's code, kept byte for byte, so what they call is named here instead:
// xterm asks before it opens a link that a program printed into the terminal. A new library, or a new call, still fails.
const THEIRS: Record<string, string[]> = { 'vendor/xterm-5.5.0.js': ['confirm'] }

const files = (readdirSync(WEB, { recursive: true }) as string[]).filter((f) => /\.(js|mjs|html)$/.test(f)).sort()

describe('no page of the dashboard opens a native browser dialog', () => {
  it('the pages and their scripts are among the files read', () => {
    for (const f of ['app.js', 'colleague.js', 'index.html', 'operator.html', 'operator.js']) expect(files).toContain(f)
  })

  it.each(files)('web/%s: confirmDialog or a toast instead of alert(), confirm(), prompt()', (f) => {
    const text = readFileSync(new URL(f, WEB), 'utf-8')
    const found = f.endsWith('.html') ? inPage(text) : inScript(text)
    if (THEIRS[f]) return expect(found.map((x) => x.name)).toEqual(THEIRS[f])
    expect(found.map((x) => `web/${f}:${x.line} ${x.name}()`)).toEqual([])
  })
})

describe('what the check sees', () => {
  it.each([
    ["if (!confirm('x')) go()", 'confirm'],
    ["const why = window.prompt('why')", 'prompt'],
    ["window?.alert('x')", 'alert'],
    ["globalThis['confirm']('x')", 'confirm'],
    ['const ask = window.confirm', 'confirm'],
    ["(confirm)('x')", 'confirm'],
    ["el.innerHTML = '<a onclick=\"return confirm(1)\">x</a>'", 'confirm'],
    ['el.innerHTML = `<a onclick="if (window.confirm(1)) go(${id})">x</a>`', 'confirm'],
  ])('a script with %s is refused', (code, name) => {
    expect(inScript(`\n${code}`)).toEqual([{ line: 2, name }])
  })

  it.each([
    "// the native confirm() froze the page\ngo()",
    "/* window.alert('x') */ go()",
    "t('why is there no confirm() here')",
    "await confirmDialog({ title })",
    "dialog.confirm('x'); form.prompt(1)",
    "const prompt = t('x'); show(prompt)",
    "el.innerHTML = '<button onclick=\"confirmDelete()\">x</button>'",
  ])('a script with %s is fine', (code) => {
    expect(inScript(code)).toEqual([])
  })

  it('a page is refused for its handlers, its javascript: links and its inline scripts, not for its text', () => {
    const html = [
      '<!doctype html><p>confirm() is not used</p><!-- alert() -->',
      '<button onclick="alert(1)">a</button>',
      '<a href="javascript:confirm(1)">b</a>',
      '<script>',
      "prompt('c')",
      '</script>',
    ].join('\n')
    expect(inPage(html)).toEqual([{ line: 2, name: 'alert' }, { line: 3, name: 'confirm' }, { line: 5, name: 'prompt' }])
  })
})
