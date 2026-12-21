import { describe, it, expect } from 'vitest'
import {
  classifyOpenCodeError,
  createOpenCodeJsonContext,
  parseOpenCodeJsonLine,
  parseOpenCodeLine
} from './opencode-events'

describe('parseOpenCodeLine', () => {
  it('emits no events for blank lines', () => {
    expect(parseOpenCodeLine('')).toEqual([])
  })

  it('parses {event:"assistant"} lines into message events', () => {
    const events = parseOpenCodeLine(JSON.stringify({ event: 'assistant', text: 'hi' }))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'message', role: 'assistant', text: 'hi' })
  })

  it('parses {event:"tool_call"} lines into tool-call events', () => {
    const events = parseOpenCodeLine(
      JSON.stringify({
        event: 'tool_call',
        id: 'tc1',
        tool: 'read_file',
        input: { path: 'X' }
      })
    )
    expect(events[0]).toMatchObject({
      kind: 'tool-call',
      id: 'tc1',
      tool: 'read_file',
      input: { path: 'X' }
    })
  })

  it('parses {event:"tool_result"} with is_error=true as ok=false', () => {
    const events = parseOpenCodeLine(
      JSON.stringify({ event: 'tool_result', id: 't', tool: 'x', is_error: true })
    )
    expect(events[0]).toMatchObject({ kind: 'tool-result', ok: false })
  })

  it('parses {event:"usage"} into cost events', () => {
    const events = parseOpenCodeLine(
      JSON.stringify({ event: 'usage', input_tokens: 10, output_tokens: 20 })
    )
    expect(events[0]).toMatchObject({ kind: 'cost', tokensIn: 10, tokensOut: 20 })
  })

  it('parses {event:"error"} into typed error events', () => {
    const events = parseOpenCodeLine(JSON.stringify({ event: 'error', message: 'boom' }))
    expect(events[0]).toMatchObject({
      kind: 'error',
      code: 'unknown',
      message: 'boom',
      recoverable: false
    })
  })

  it('falls back to plain assistant text when JSON parsing fails', () => {
    const events = parseOpenCodeLine('{ not really json')
    expect(events[0]).toMatchObject({ kind: 'message', role: 'assistant' })
  })

  it('treats plain text lines as assistant messages', () => {
    const events = parseOpenCodeLine('plain narrative')
    expect(events[0]).toMatchObject({ kind: 'message', text: 'plain narrative' })
  })

  it('falls back to assistant text for unknown structured events', () => {
    const events = parseOpenCodeLine(JSON.stringify({ event: 'mystery' }))
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('message')
  })
})

describe('parseOpenCodeJsonLine', () => {
  it('accumulates text events and captures the session id', () => {
    const ctx = createOpenCodeJsonContext()
    const e1 = parseOpenCodeJsonLine(
      JSON.stringify({ type: 'step_start', timestamp: 1, sessionID: 'ses-1', part: { type: 'step-start' } }),
      ctx
    )
    expect(e1).toEqual([])
    const e2 = parseOpenCodeJsonLine(
      JSON.stringify({ type: 'text', timestamp: 2, sessionID: 'ses-1', part: { type: 'text', text: '{"a":' } }),
      ctx
    )
    expect(e2[0]).toMatchObject({ kind: 'message', role: 'assistant', text: '{"a":' })
    parseOpenCodeJsonLine(
      JSON.stringify({ type: 'text', timestamp: 3, sessionID: 'ses-1', part: { type: 'text', text: '1}' } }),
      ctx
    )
    expect(ctx).toMatchObject({ texts: ['{"a":', '1}'], sessionId: 'ses-1' })
    expect(ctx.texts.join('')).toBe('{"a":1}')
  })

  it('collects usage and cost from step_finish', () => {
    const ctx = createOpenCodeJsonContext()
    const events = parseOpenCodeJsonLine(
      JSON.stringify({
        type: 'step_finish',
        timestamp: 4,
        sessionID: 'ses-1',
        part: { type: 'step-finish', reason: 'stop', tokens: { input: 10, output: 3 }, cost: 0.001 }
      }),
      ctx
    )
    expect(ctx).toMatchObject({ tokensIn: 10, tokensOut: 3, costUsd: 0.001 })
    expect(events).toEqual([{ kind: 'cost', tokensIn: 10, tokensOut: 3 }])
  })

  it('emits tool_use as tool-call events', () => {
    const ctx = createOpenCodeJsonContext()
    const events = parseOpenCodeJsonLine(
      JSON.stringify({
        type: 'tool_use',
        timestamp: 5,
        sessionID: 'ses-1',
        part: { id: 'prt-1', tool: 'read', state: { status: 'completed', input: { path: 'a' } } }
      }),
      ctx
    )
    expect(events[0]).toMatchObject({ kind: 'tool-call', id: 'prt-1', tool: 'read', input: { path: 'a' } })
  })

  it('reads errors, flagging quota text as quota-exceeded', () => {
    const ctx = createOpenCodeJsonContext()
    const events = parseOpenCodeJsonLine(
      JSON.stringify({ type: 'error', timestamp: 6, sessionID: 's', error: { name: 'X', data: { message: 'boom' } } }),
      ctx
    )
    expect(ctx.error?.code).toBe('unknown')
    expect(events[0]).toMatchObject({ kind: 'error', message: 'boom' })
    expect(classifyOpenCodeError('You have hit your weekly limit').code).toBe('quota-exceeded')
    expect(classifyOpenCodeError('This API key has expired. Create a new API key in OpenCode Console.').code).toBe('provider-not-authenticated')
    expect(classifyOpenCodeError('boom').code).toBe('unknown')
  })

  it('ignores unknown event types and blank lines', () => {
    const ctx = createOpenCodeJsonContext()
    expect(parseOpenCodeJsonLine(JSON.stringify({ type: 'mystery' }), ctx)).toEqual([])
    expect(parseOpenCodeJsonLine('', ctx)).toEqual([])
  })

  it('falls back to legacy parsing for non-event JSON and to text otherwise', () => {
    const ctx = createOpenCodeJsonContext()
    const legacy = parseOpenCodeJsonLine(JSON.stringify({ event: 'assistant', text: 'hi' }), ctx)
    expect(legacy[0]).toMatchObject({ kind: 'message', text: 'hi' })
    const plain = parseOpenCodeJsonLine('{ not json', ctx)
    expect(plain[0]).toMatchObject({ kind: 'message', role: 'assistant' })
  })
})
