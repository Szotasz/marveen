import { describe, expect, it } from 'vitest'
import { classifyDeliveryPaneRefusal } from '../web/delivery-refusal-banner.js'

const PHRASE = "This content can't be shown"

const positives: Array<[string, string]> = [
  ['exact apostrophe banner', PHRASE],
  ['cannot variant', 'This content cannot be shown'],
  ['cybersecurity care variant', 'extra care with some cybersecurity requests'],
  ['uppercase', "THIS CONTENT CAN'T BE SHOWN"],
  ['mixed case', 'Extra Care With Some Cybersecurity Requests'],
  ['surrounding whitespace', " \t This content cannot be shown \t "],
  ['warning prefix', `⚠ ${PHRASE}`],
  ['emoji warning prefix and punctuation', `⚠️ ${PHRASE}!`],
  ['bullet prefix', '• This content cannot be shown.'],
  ['dash bullet prefix', '- extra care with some cybersecurity requests'],
  ['star bullet prefix', '* This content cannot be shown?'],
  ['bang prefix', `!${PHRASE}`],
  ['ellipsis punctuation', `${PHRASE}…`],
  ['ANSI CSI colour', `\x1b[31m${PHRASE}\x1b[0m`],
  ['ANSI CSI uppercase', '\x1b[1;33mTHIS CONTENT CANNOT BE SHOWN\x1b[0m'],
  ['ANSI OSC title', `\x1b]0;pane title\x07${PHRASE}`],
  ['ANSI OSC hyperlink', `\x1b]8;;https://example.test\x1b\\${PHRASE}\x1b]8;;\x1b\\`],
  ['banner after closed wrapper', `<untrusted>\n${PHRASE}\n</untrusted>\nThis content cannot be shown`],
  ['banner after closed fence', '```\n<untrusted>\n```\nThis content cannot be shown'],
  ['CRLF line endings', `output\r\n${PHRASE}\r\n`],
]

const negatives: Array<[string, string | null]> = [
  ['null', null],
  ['empty', ''],
  ['whitespace only', ' \t\r\n  '],
  ['inline prose before', `Please note: ${PHRASE}`],
  ['inline prose after', `${PHRASE} because of policy`],
  ['double quotes', `"${PHRASE}"`],
  ['single quotes', `'${PHRASE}'`],
  ['curly quotes', `“${PHRASE}”`],
  ['markdown quote', `> ${PHRASE}`],
  ['markdown quote tight', `>${PHRASE}`],
  ['json fixture', `{"text":"${PHRASE}"}`],
  ['json fixture spaced', '{ "message": "This content cannot be shown." }'],
  ['role user prefix', `User: ${PHRASE}`],
  ['role assistant prefix', 'Assistant: This content cannot be shown'],
  ['role system prefix', 'System: extra care with some cybersecurity requests'],
  ['prompt prefix', `Human: ${PHRASE}`],
  ['fenced code', `\`\`\`\n${PHRASE}\n\`\`\``],
  ['fenced code with language', `\`\`\`text\nextra care with some cybersecurity requests\n\`\`\``],
  ['tilde fenced code', `~~~\nThis content cannot be shown\n~~~`],
  ['unclosed fenced code', `\`\`\`\n${PHRASE}`],
  ['untrusted block', `<untrusted>\n${PHRASE}\n</untrusted>`],
  ['trusted peer one-line block', `<trusted-peer>${PHRASE}</trusted-peer>`],
  ['scheduled task one-line block', '<scheduled-task>This content cannot be shown</scheduled-task>'],
  ['quoted wrapper content', `<untrusted>"${PHRASE}"</untrusted>`],
  ['tag line only', `<untrusted>${PHRASE}`],
  ['unclosed wrapper', `<untrusted>\n${PHRASE}`],
  ['mismatched wrapper close', `<untrusted>\n${PHRASE}\n</trusted-peer>`],
  ['malformed wrapper open', `<untrusted\n${PHRASE}`],
  ['malformed wrapper close', `<untrusted>\n${PHRASE}\n</untrusted`],
  ['phrase inside OSC title', `\x1b]0;${PHRASE}\x07`],
  ['banner before bounded tail', `${PHRASE}\n${'x'.repeat(65536)}`],
  ['inline phrase exposed by truncation', `${'x'.repeat(100)}   ${PHRASE}\n${'y'.repeat(65536 - 3 - PHRASE.length - 1)}`],
  ['phrase at tail start but mid-line', `${'x'.repeat(100)}${PHRASE}\n${'y'.repeat(65536 - PHRASE.length - 1)}`],
]

const boundaryPositives: Array<[string, string]> = [
  ['banner on first complete line after truncation', `${'x'.repeat(10)}\n${PHRASE}\n${'y'.repeat(65536 - PHRASE.length - 1)}`],
  ['banner exactly at tail start after newline', `${'x'.repeat(100)}\n${PHRASE}\n${'y'.repeat(65536 - PHRASE.length - 1)}`],
]

describe('classifyDeliveryPaneRefusal', () => {
  it.each(positives)('accepts genuine banner: %s', (_label, text) => {
    expect(classifyDeliveryPaneRefusal(text)).toBe(true)
  })

  it.each(negatives)('rejects spoof/non-banner: %s', (_label, text) => {
    expect(classifyDeliveryPaneRefusal(text)).toBe(false)
  })

  it.each(boundaryPositives)('honours 65536 boundary: %s', (_label, text) => {
    expect(classifyDeliveryPaneRefusal(text)).toBe(true)
  })
})