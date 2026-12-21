import { describe, expect, it } from 'vitest'
import { extractJsonCandidate } from './json-extract'

describe('extractJsonCandidate', () => {
  it('returns undefined for empty or non-JSON text', () => {
    expect(extractJsonCandidate('')).toBeUndefined()
    expect(extractJsonCandidate('   ')).toBeUndefined()
    expect(extractJsonCandidate('just some prose, no braces at all')).toBeUndefined()
  })

  it('parses clean JSON as is', () => {
    expect(extractJsonCandidate('{"facts": []}')).toEqual({ facts: [] })
    expect(extractJsonCandidate('[1, 2]')).toEqual([1, 2])
  })

  it('prefers a fenced block over surrounding chatter', () => {
    const text = 'Here is your synthesis:\n```json\n{"facts": [{"id": "f1"}]}\n```\nHope that helps.'
    expect(extractJsonCandidate(text)).toEqual({ facts: [{ id: 'f1' }] })
  })

  it('finds JSON embedded in TUI noise line by line', () => {
    const text = ['> build · muse-spark', '{', '"facts": [', '{"id": "f1"}', ']', '}'].join('\n')
    expect(extractJsonCandidate(text)).toEqual({ facts: [{ id: 'f1' }] })
  })

  it('strips ANSI escapes before parsing', () => {
    const esc = String.fromCharCode(27)
    expect(extractJsonCandidate(`${esc}[0m{"a": 1}${esc}[0m`)).toEqual({ a: 1 })
  })

  it('ignores braces inside string literals when spanning', () => {
    const text = `prefix {"claim": "a { brace } in text", "n": 1} suffix`
    expect(extractJsonCandidate(text)).toEqual({ claim: 'a { brace } in text', n: 1 })
  })

  it('returns the largest span when several values are present', () => {
    const text = `{"small": 1} and then {"big": {"nested": [1, 2, 3]}}`
    expect(extractJsonCandidate(text)).toEqual({ big: { nested: [1, 2, 3] } })
  })

  it('closes a span whose closer never arrived', () => {
    expect(extractJsonCandidate('{"a": 1')).toEqual({ a: 1 })
    expect(extractJsonCandidate('{"facts": [{"id": "f1"}')).toEqual({ facts: [{ id: 'f1' }] })
  })

  it('repairs a closer that does not match the span it closes', () => {
    // The shape a real `script` run returned: a `}` where the array's `]`
    // belonged, and two closers the model never got to.
    const text = '{"title": "How Claude Became a Top Player in AI", "sections": [{"id": "s1", "lines": [{"id": "l1", "text": "Hi"}]}}]}'
    expect(extractJsonCandidate(text)).toEqual({
      title: 'How Claude Became a Top Player in AI',
      sections: [{ id: 's1', lines: [{ id: 'l1', text: 'Hi' }] }]
    })
  })

  it('recovers a broken answer that followed chatter', () => {
    const text = 'Here you go.\n{"a": 1}\nHope that helps.'
    expect(extractJsonCandidate(text)).toEqual({ a: 1 })
  })

  it('refuses to repair a span that ends inside a string', () => {
    expect(extractJsonCandidate('{"text": "cut off mid sen')).toBeUndefined()
  })

  it('refuses to repair into a value it would have to invent', () => {
    expect(extractJsonCandidate('{"a": tru')).toBeUndefined()
    expect(extractJsonCandidate('use {"a": 1} as the shape')).toEqual({ a: 1 })
  })
})
