import { describe, it, expect } from 'vitest'
import {
  parseAntigravityStreamJsonLine,
  createAntigravityParseContext
} from './antigravity-events'

describe('parseAntigravityStreamJsonLine', () => {
  it('returns empty events for empty or whitespace-only lines', () => {
    expect(parseAntigravityStreamJsonLine('')).toEqual({ events: [] })
    expect(parseAntigravityStreamJsonLine('   \n\t ')).toEqual({ events: [] })
  })

  it('marks unparseable non-JSON lines', () => {
    expect(parseAntigravityStreamJsonLine('this is not json')).toEqual({
      events: [],
      unparseable: true
    })
  })

  it('handles init event silently', () => {
    const initLine = JSON.stringify({
      event: 'init',
      conversation_id: 'conv-123',
      init: { cwd: '/test', tools: ['view_file'] }
    })
    const res = parseAntigravityStreamJsonLine(initLine)
    expect(res.events).toHaveLength(0)
    expect(res.unparseable).toBeFalsy()
  })

  it('parses tool call (ACTIVE) and tool result (DONE)', () => {
    const ctx = createAntigravityParseContext()

    const toolCallLine = JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-123',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'find_by_name',
        tool_info: {
          name: 'find_by_name',
          parameters: { Pattern: '*.tsx', SearchDirectory: '/app' }
        }
      }
    })

    const callRes = parseAntigravityStreamJsonLine(toolCallLine, ctx)
    expect(callRes.events).toEqual([
      {
        kind: 'tool-call',
        id: 'conv-123:2',
        tool: 'find_by_name',
        input: { Pattern: '*.tsx', SearchDirectory: '/app' }
      }
    ])

    const toolResultLine = JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-123',
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'find_by_name',
        tool_info: {
          name: 'find_by_name',
          parameters: { Pattern: '*.tsx', SearchDirectory: '/app' },
          output: 'src/Root.tsx\nsrc/Main.tsx'
        }
      }
    })

    const resultRes = parseAntigravityStreamJsonLine(toolResultLine, ctx)
    expect(resultRes.events).toEqual([
      {
        kind: 'tool-result',
        id: 'conv-123:2',
        tool: 'find_by_name',
        output: 'src/Root.tsx\nsrc/Main.tsx',
        ok: true
      }
    ])
  })

  it('parses agent text delta and token usage in step_update', () => {
    const deltaLine = JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-123',
        step_index: 3,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: 'Here is the code:\n',
        usage: {
          input_tokens: 1500,
          output_tokens: 200,
          thinking_tokens: 50,
          total_tokens: 1750
        }
      }
    })

    const res = parseAntigravityStreamJsonLine(deltaLine)
    expect(res.events).toEqual([
      {
        kind: 'message',
        role: 'assistant',
        text: 'Here is the code:\n',
        markdown: true
      },
      {
        kind: 'cost',
        tokensIn: 1500,
        tokensOut: 200
      }
    ])
  })

  it('parses thinking step_update', () => {
    const thinkingLine = JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-123',
        step_index: 1,
        state: 'DONE',
        step_type: 'thinking',
        text: 'Planning the change...'
      }
    })

    const res = parseAntigravityStreamJsonLine(thinkingLine)
    expect(res.events).toEqual([
      {
        kind: 'thinking',
        text: 'Planning the change...'
      }
    ])
  })

  it('parses success result with final message and total tokens', () => {
    const resultLine = JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-123',
        status: 'SUCCESS',
        response: 'Finished the task successfully.',
        duration_seconds: 5.4,
        usage: {
          input_tokens: 12000,
          output_tokens: 850,
          total_tokens: 12850
        }
      }
    })

    const res = parseAntigravityStreamJsonLine(resultLine)
    expect(res.events).toEqual([
      {
        kind: 'message',
        role: 'assistant',
        text: 'Finished the task successfully.',
        markdown: true,
        final: true
      },
      {
        kind: 'cost',
        tokensIn: 12000,
        tokensOut: 850
      }
    ])
  })

  it('parses failed result as error', () => {
    const failedLine = JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-123',
        status: 'ERROR',
        error_message: 'Workspace file write permissions denied',
        usage: {
          input_tokens: 500,
          output_tokens: 50
        }
      }
    })

    const res = parseAntigravityStreamJsonLine(failedLine)
    expect(res.events).toEqual([
      {
        kind: 'error',
        code: 'unknown',
        message: 'Workspace file write permissions denied',
        recoverable: false
      },
      {
        kind: 'cost',
        tokensIn: 500,
        tokensOut: 50
      }
    ])
  })
})
