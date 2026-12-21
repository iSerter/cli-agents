import type { CliEvent } from '../../common/types'

export interface ParseOutcome {
  events: CliEvent[]
  /** True when the line wasn't valid JSON at all. */
  unparseable?: boolean
  /** True when the line was valid JSON but carried an unhandled event structure. */
  unknownType?: boolean
}

export interface AntigravityParseContext {
  toolNames: Map<string, string>
}

export function createAntigravityParseContext(): AntigravityParseContext {
  return { toolNames: new Map() }
}

let _counter = 0
function generateId(): string {
  _counter = (_counter + 1) % 1_000_000
  return `agy-${Date.now()}-${_counter}`
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/**
 * Parse an NDJSON line emitted by Antigravity CLI (`agy -p ... --output-format stream-json`).
 *
 * Antigravity CLI emits structured event envelopes such as:
 * - `{"event":"init", ...}`
 * - `{"event":"step_update", "step_update": {"step_type":"tool"|"agent_response"|"thinking"|"user_input", "state":"ACTIVE"|"DONE", ...}}`
 * - `{"event":"result", "result": {"status":"SUCCESS"|"ERROR", "response":"...", "usage":{...}}}`
 */
export function parseAntigravityStreamJsonLine(
  line: string,
  ctx?: AntigravityParseContext
): ParseOutcome {
  const trimmed = line.trim()
  if (!trimmed) return { events: [] }

  let payload: unknown
  try {
    payload = JSON.parse(trimmed)
  } catch {
    return { events: [], unparseable: true }
  }

  if (!payload || typeof payload !== 'object') {
    return { events: [], unparseable: true }
  }

  const obj = payload as Record<string, unknown>

  // Top-level error object
  if (typeof obj.error === 'string') {
    return {
      events: [
        {
          kind: 'error',
          code: 'unknown',
          message: obj.error,
          recoverable: false
        }
      ]
    }
  }

  const eventType = typeof obj.event === 'string' ? obj.event : ''

  switch (eventType) {
    case 'init': {
      // Session init metadata
      return { events: [] }
    }

    case 'step_update': {
      const stepUpdate = obj.step_update as Record<string, unknown> | undefined
      if (!stepUpdate || typeof stepUpdate !== 'object') {
        return { events: [] }
      }

      const stepType = typeof stepUpdate.step_type === 'string' ? stepUpdate.step_type : ''
      const state = typeof stepUpdate.state === 'string' ? stepUpdate.state : ''
      const conversationId = String(stepUpdate.conversation_id ?? '')
      const stepIndex = stepUpdate.step_index ?? generateId()
      const stepKey = `${conversationId}:${stepIndex}`

      const events: CliEvent[] = []

      if (stepType === 'tool') {
        const toolInfo = (stepUpdate.tool_info as Record<string, unknown> | undefined) ?? {}
        const toolName = String(
          stepUpdate.tool_name ?? toolInfo.name ?? toolInfo.tool ?? 'unknown'
        )

        if (state === 'ACTIVE') {
          ctx?.toolNames.set(stepKey, toolName)
          const input = toolInfo.parameters ?? toolInfo.input ?? toolInfo.arguments ?? {}
          events.push({
            kind: 'tool-call',
            id: stepKey,
            tool: toolName,
            input
          })
        } else if (state === 'DONE') {
          const resolvedName = ctx?.toolNames.get(stepKey) ?? toolName
          const output = toolInfo.output ?? toolInfo.result ?? null
          const isError = toolInfo.is_error === true || stepUpdate.is_error === true
          events.push({
            kind: 'tool-result',
            id: stepKey,
            tool: resolvedName,
            output,
            ok: !isError
          })
        }
      } else if (stepType === 'agent_response' || stepType === 'assistant') {
        const textDelta = typeof stepUpdate.text_delta === 'string'
          ? stepUpdate.text_delta
          : typeof stepUpdate.text === 'string'
            ? stepUpdate.text
            : ''

        if (textDelta) {
          events.push({
            kind: 'message',
            role: 'assistant',
            text: textDelta,
            markdown: true
          })
        }

        const usage = stepUpdate.usage as Record<string, unknown> | undefined
        if (usage) {
          const tokensIn = numOrUndef(usage.input_tokens)
          const tokensOut = numOrUndef(usage.output_tokens)
          if (tokensIn || tokensOut) {
            events.push({
              kind: 'cost',
              tokensIn,
              tokensOut
            })
          }
        }
      } else if (stepType === 'thinking') {
        const thinkingText = typeof stepUpdate.text === 'string'
          ? stepUpdate.text
          : typeof stepUpdate.thinking === 'string'
            ? stepUpdate.thinking
            : ''
        if (thinkingText) {
          events.push({
            kind: 'thinking',
            text: thinkingText
          })
        }
      } else if (stepType === 'user_input') {
        // Echo of user input / turn start
        return { events: [] }
      }

      return { events }
    }

    case 'result': {
      const result = obj.result as Record<string, unknown> | undefined
      if (!result || typeof result !== 'object') {
        return { events: [] }
      }

      const events: CliEvent[] = []
      const status = typeof result.status === 'string' ? result.status : ''
      const responseText = typeof result.response === 'string'
        ? result.response
        : typeof result.text === 'string'
          ? result.text
          : ''

      if (responseText) {
        events.push({
          kind: 'message',
          role: 'assistant',
          text: responseText,
          markdown: true,
          final: true
        })
      }

      if (status && status !== 'SUCCESS') {
        const errorMsg = typeof result.error_message === 'string'
          ? result.error_message
          : typeof result.error === 'string'
            ? result.error
            : responseText || `Antigravity run completed with status: ${status}`
        events.push({
          kind: 'error',
          code: 'unknown',
          message: errorMsg,
          recoverable: false
        })
      }

      const usage = result.usage as Record<string, unknown> | undefined
      if (usage) {
        const tokensIn = numOrUndef(usage.input_tokens)
        const tokensOut = numOrUndef(usage.output_tokens)
        if (tokensIn || tokensOut) {
          events.push({
            kind: 'cost',
            tokensIn,
            tokensOut
          })
        }
      }

      return { events }
    }

    default:
      return { events: [], unknownType: true }
  }
}
