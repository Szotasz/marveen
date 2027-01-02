// The Kanban timeline called openCardDetail(), which does not exist. The typeof guard hid the error, so clicking a
// row label or a bar did nothing.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')

describe('Kanban timeline card click', () => {
  it('does not call the missing openCardDetail()', () => {
    expect(src).not.toContain('openCardDetail')
  })

  it.each(['rowLabel', 'bar'])('%s opens the card details', (el) => {
    expect(src).toContain(`${el}.addEventListener('click', () => showCardDetail(card))`)
  })

  it('showCardDetail() exists', () => {
    expect(src).toContain('async function showCardDetail(card, refresh = false) {')
  })
})
