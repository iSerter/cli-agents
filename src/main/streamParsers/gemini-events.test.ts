import { describe, it, expect } from 'vitest'
import { classifyGeminiError, parseGeminiJsonOutput, parseGeminiLine } from './gemini-events'

describe('parseGeminiLine', () => {
  it('emits no events for blank lines', () => {
    expect(parseGeminiLine('')).toEqual([])
    expect(parseGeminiLine('   ')).toEqual([])
  })

  it('parses [tool:name] input lines as tool-calls', () => {
    const events = parseGeminiLine('[tool:read_file] path="README.md"')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: 'tool-call',
      tool: 'read_file',
      input: 'path="README.md"'
    })
  })

  it('parses [tool:name] -> result lines as tool-results', () => {
    const events = parseGeminiLine('[tool:read_file] -> some content')
    expect(events[0]).toMatchObject({
      kind: 'tool-result',
      tool: 'read_file',
      output: 'some content',
      ok: true
    })
  })

  it('parses error: prefix lines as typed error events', () => {
    const events = parseGeminiLine('Error: API key invalid')
    expect(events[0]).toMatchObject({
      kind: 'error',
      code: 'unknown',
      message: 'API key invalid',
      recoverable: false
    })
  })

  it('falls back to assistant messages for unrecognized lines (no throw)', () => {
    const events = parseGeminiLine('plain output text')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', role: 'assistant', text: 'plain output text' })
  })
})

describe('parseGeminiJsonOutput', () => {
  it('reads response, token stats and session id', () => {
    const out = parseGeminiJsonOutput(
      JSON.stringify({
        response: '{"title": "t"}',
        stats: { models: { 'gemini-2.5-flash': { tokens: { prompt: 100, candidates: 20, total: 120 } } } },
        session_id: 'sess-7'
      })
    )
    expect(out).toMatchObject({ response: '{"title": "t"}', tokensIn: 100, tokensOut: 20, sessionId: 'sess-7' })
    expect(out.error).toBeUndefined()
  })

  it('reads errors, flagging rate limits as quota-exceeded', () => {
    const out = parseGeminiJsonOutput(
      JSON.stringify({ response: null, error: { type: 'ApiError', message: 'Rate limit exceeded', code: 429 } })
    )
    expect(out.error?.code).toBe('quota-exceeded')
    expect(out.response).toBeUndefined()
    expect(classifyGeminiError('boom').code).toBe('unknown')
  })

  it('flags a CLI that cannot sign in as provider-not-authenticated, not as a bad answer', () => {
    expect(classifyGeminiError('Error authenticating: IneligibleTierError: This client is no longer supported').code).toBe(
      'provider-not-authenticated'
    )
    expect(classifyGeminiError('resource_exhausted').code).toBe('quota-exceeded')
  })

  it('returns {} for unparseable output instead of throwing', () => {
    expect(parseGeminiJsonOutput('not json at all')).toEqual({})
    expect(parseGeminiJsonOutput('')).toEqual({})
  })
})
