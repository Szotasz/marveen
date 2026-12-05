const LIMIT = 65536
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const WRAPPER_RE = /<\s*(\/?)\s*((?:untrusted|trusted[-_]peer|scheduled[-_]task)(?:[-_][a-z0-9-]+)*)/gi
const BANNER_RE = /^\s*(?:[!*+\-–—•·‣◦▪▸►▶→»⚠⚡❌⛔]️?\s*)?(?:this content can't be shown|this content cannot be shown|extra care with some cybersecurity requests)[.!?…]*\s*$/i
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/

type WrapperTag = { name: string; closing: boolean; complete: boolean }

function wrapperTags(line: string): WrapperTag[] {
  const tags: WrapperTag[] = []
  WRAPPER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = WRAPPER_RE.exec(line)) !== null) {
    tags.push({
      name: match[2].toLowerCase(),
      closing: match[1] === '/',
      complete: /^[^<>]*>/.test(line.slice(WRAPPER_RE.lastIndex)),
    })
  }
  return tags
}

function applyWrapperTags(wrappers: string[], tags: WrapperTag[]): void {
  for (const tag of tags) {
    if (!tag.closing) {
      wrappers.push(tag.name)
    } else if (tag.complete && tag.name === wrappers[wrappers.length - 1]) {
      wrappers.pop()
    }
  }
}

function boundedTailLines(text: string): string[] {
  let start = 0
  let truncated = false
  if (text.length > LIMIT) {
    start = text.length - LIMIT
    const previous = text.charCodeAt(start - 1)
    truncated = previous !== 10 && previous !== 13
  }
  let tail = text.slice(start)
  if (truncated) {
    const firstBreak = tail.search(/[\r\n]/)
    if (firstBreak < 0) return []
    tail = tail.slice(firstBreak)
  }
  return tail.split(/\r\n|\r|\n/)
}

// Imperfect diagnostic only: never a basis for automatic action.
export function classifyDeliveryPaneRefusal(text: string | null): boolean {
  if (typeof text !== 'string' || text.length === 0) return false
  let wrappers: string[] = []
  let fence: { char: string; length: number } | null = null

  for (const rawLine of boundedTailLines(text)) {
    const line = rawLine.replace(ANSI_RE, '')
    if (wrappers.length > 0) {
      applyWrapperTags(wrappers, wrapperTags(line))
      continue
    }
    if (fence !== null) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null
      continue
    }
    const tags = wrapperTags(line)
    if (tags.length > 0) {
      applyWrapperTags(wrappers, tags)
      continue
    }
    const open = FENCE_OPEN_RE.exec(line)
    if (open) {
      fence = { char: open[1][0], length: open[1].length }
      continue
    }
    if (BANNER_RE.test(line)) return true
  }
  return false
}