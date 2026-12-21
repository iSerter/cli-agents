import { describe, it, expect } from 'vitest'
import { createStreamParseContext, parseClaudeStreamJsonLine } from './stream-json'

describe('parseClaudeStreamJsonLine', () => {
  it('returns no events for blank lines', () => {
    expect(parseClaudeStreamJsonLine('')).toEqual({ events: [] })
    expect(parseClaudeStreamJsonLine('   ')).toEqual({ events: [] })
  })

  it('marks invalid JSON as unparseable (does not throw)', () => {
    const result = parseClaudeStreamJsonLine('not-json{')
    expect(result.events).toEqual([])
    expect(result.unparseable).toBe(true)
  })

  it('ignores `system` events without an error field', () => {
    const result = parseClaudeStreamJsonLine(JSON.stringify({ type: 'system', session_id: 'x' }))
    expect(result.events).toEqual([])
  })

  it('emits a typed AgentEvent for `system` events with an error string', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({ type: 'system', error: 'boom' })
    )
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      kind: 'error',
      code: 'subprocess-crashed',
      message: 'boom',
      recoverable: false
    })
  })

  it('parses an assistant `message` line into a message event', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({ type: 'assistant', message: 'hello' })
    )
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      kind: 'message',
      role: 'assistant',
      text: 'hello'
    })
  })

  it('parses a `tool_use` line into a tool-call event', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'tool_use',
        id: 't_1',
        name: 'read_file',
        input: { path: 'README.md' }
      })
    )
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      kind: 'tool-call',
      id: 't_1',
      tool: 'read_file',
      input: { path: 'README.md' }
    })
  })

  it('parses a `tool_result` line into a tool-result event, respecting is_error', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'tool_result',
        tool_use_id: 't_1',
        name: 'read_file',
        content: 'ok',
        is_error: false
      })
    )
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      kind: 'tool-result',
      tool: 'read_file',
      ok: true
    })

    const errResult = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'tool_result',
        tool_use_id: 't_2',
        name: 'read_file',
        is_error: true,
        content: 'boom'
      })
    )
    expect(errResult.events[0]).toMatchObject({ ok: false })
  })

  it('parses a `result` event with usage into a cost event including subscription info', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        message: 'done',
        cost_usd: 0.0123,
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 25
        }
      })
    )
    const cost = result.events.find((e) => e.kind === 'cost')
    expect(cost).toBeDefined()
    expect(cost).toMatchObject({
      kind: 'cost',
      tokensIn: 100,
      tokensOut: 50,
      usd: 0.0123
    })
    expect((cost as { subscriptionUsage?: string }).subscriptionUsage).toContain('cache read 200')
    expect((cost as { subscriptionUsage?: string }).subscriptionUsage).toContain('cache wrote 25')
  })

  it('returns events for `error` types with `unknown` code', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({ type: 'error', message: 'bad' })
    )
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({ kind: 'error', code: 'unknown', message: 'bad' })
  })

  it('flags unknown event types as schema drift, not as unparseable raw text', () => {
    const result = parseClaudeStreamJsonLine(JSON.stringify({ type: 'mystery' }))
    expect(result.events).toEqual([])
    expect(result.unknownType).toBe(true)
    expect(result.unparseable).toBeUndefined()
  })

  // --- Real `--output-format stream-json --verbose` envelopes -----------------

  it('unwraps an `assistant` envelope into text and tool-call events', () => {
    const ctx = createStreamParseContext()
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me check the style guide.' },
            {
              type: 'tool_use',
              id: 'toolu_01B7',
              name: 'Bash',
              input: { command: 'grep -n iconNames src/style-guide.ts' }
            }
          ]
        }
      }),
      ctx
    )
    expect(result.unparseable).toBeUndefined()
    expect(result.unknownType).toBeUndefined()
    expect(result.events).toHaveLength(2)
    expect(result.events[0]).toMatchObject({
      kind: 'message',
      role: 'assistant',
      text: 'Let me check the style guide.'
    })
    // Intermediate turns must not be marked final.
    expect((result.events[0] as { final?: boolean }).final).toBeUndefined()
    expect(result.events[1]).toMatchObject({
      kind: 'tool-call',
      id: 'toolu_01B7',
      tool: 'Bash'
    })
  })

  it('emits thinking blocks from an `assistant` envelope', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] }
      })
    )
    expect(result.events).toEqual([{ kind: 'thinking', text: 'hmm' }])
  })

  it('turns a `user` tool_result envelope into a tool-result event, never assistant text', () => {
    const ctx = createStreamParseContext()
    parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_01B7', name: 'Bash', input: {} }]
        }
      }),
      ctx
    )
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01B7',
              content: 'This Bash command contains multiple operations.',
              is_error: true
            }
          ]
        }
      }),
      ctx
    )
    expect(result.unparseable).toBeUndefined()
    expect(result.unknownType).toBeUndefined()
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({
      kind: 'tool-result',
      id: 'toolu_01B7',
      // name recovered from the earlier tool_use via the parse context
      tool: 'Bash',
      ok: false
    })
    expect(result.events.some((e) => e.kind === 'message')).toBe(false)
  })

  it('reads the final answer from `result` and marks it final', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '# Research Notes',
        total_cost_usd: 0.0075,
        usage: { input_tokens: 2, output_tokens: 4 }
      })
    )
    const msg = result.events.find((e) => e.kind === 'message')
    expect(msg).toMatchObject({
      kind: 'message',
      role: 'assistant',
      text: '# Research Notes',
      final: true
    })
    expect(result.events.find((e) => e.kind === 'cost')).toMatchObject({ usd: 0.0075 })
    expect(result.events.some((e) => e.kind === 'error')).toBe(false)
  })

  it('emits an error for a non-success `result` subtype', () => {
    const result = parseClaudeStreamJsonLine(
      JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true })
    )
    expect(result.events).toContainEqual(
      expect.objectContaining({ kind: 'error', code: 'context-overflow' })
    )
  })

  it('ignores rate_limit_event and other informational lines', () => {
    for (const type of ['rate_limit_event', 'stream_event', 'control_request']) {
      const result = parseClaudeStreamJsonLine(JSON.stringify({ type, foo: 1 }))
      expect(result).toEqual({ events: [] })
    }
  })
})
