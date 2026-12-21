import type { CliEvent, CliRunError } from '../../common/types'

let _counter = 0
function generateId(): string {
  _counter = (_counter + 1) % 1_000_000
  return `opencode-${Date.now()}-${_counter}`
}

const OPENCODE_QUOTA_TEXT =
  /session limit|usage limit|weekly limit|rate limit|quota|too many requests|429/i
const OPENCODE_AUTH_TEXT =
  /not logged in|not authenticated|unauthorized|401|no credentials|opencode auth login|invalid api key|api key has expired|token has expired|authentication failed/i

export function classifyOpenCodeError(message: string): CliRunError {
  if (OPENCODE_QUOTA_TEXT.test(message)) {
    return { code: 'quota-exceeded', message }
  }
  if (OPENCODE_AUTH_TEXT.test(message)) {
    return { code: 'provider-not-authenticated', message }
  }
  return { code: 'unknown', message }
}

export function parseOpenCodeLine(line: string): CliEvent[] {
  const text = line.trim()
  if (!text) return []
  if (text.startsWith('{')) {
    try {
      const evt = JSON.parse(text) as Record<string, unknown>
      const type = String(evt.event ?? evt.type ?? '')
      switch (type) {
        case 'assistant':
        case 'message':
          return [
            {
              kind: 'message',
              role: 'assistant',
              text: String(evt.text ?? evt.content ?? ''),
              markdown: true
            }
          ]
        case 'tool_call':
        case 'tool-call':
          return [
            {
              kind: 'tool-call',
              id: String(evt.id ?? generateId()),
              tool: String(evt.tool ?? evt.name ?? 'unknown'),
              input: evt.input ?? evt.arguments ?? {}
            }
          ]
        case 'tool_result':
        case 'tool-result':
          return [
            {
              kind: 'tool-result',
              id: String(evt.id ?? generateId()),
              tool: String(evt.tool ?? evt.name ?? 'unknown'),
              output: evt.output ?? evt.result ?? null,
              ok: evt.is_error !== true && evt.error == null
            }
          ]
        case 'usage':
          return [
            {
              kind: 'cost',
              tokensIn: typeof evt.input_tokens === 'number' ? evt.input_tokens : undefined,
              tokensOut: typeof evt.output_tokens === 'number' ? evt.output_tokens : undefined
            }
          ]
        case 'error': {
          const msg = String(evt.message ?? evt.error ?? 'OpenCode reported an error')
          const classified = classifyOpenCodeError(msg)
          return [
            {
              kind: 'error',
              code: classified.code,
              message: msg,
              recoverable: false
            }
          ]
        }
      }
    } catch {
      // Fall through to plain text.
    }
  }
  return [{ kind: 'message', role: 'assistant', text, markdown: false }]
}

export interface OpenCodeJsonContext {
  /** Assistant text chunks, in order; join to recover the answer. */
  texts: string[]
  tokensIn: number
  tokensOut: number
  costUsd: number
  sessionId?: string
  reportedModel?: string
  error?: CliRunError
}

export function createOpenCodeJsonContext(): OpenCodeJsonContext {
  return { texts: [], tokensIn: 0, tokensOut: 0, costUsd: 0 }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export function parseOpenCodeJsonLine(line: string, ctx: OpenCodeJsonContext): CliEvent[] {
  const text = line.trim()
  if (!text) return []
  let evt: any
  try {
    evt = JSON.parse(text)
  } catch {
    return [{ kind: 'message', role: 'assistant', text, markdown: false }]
  }
  if (!evt || typeof evt !== 'object' || typeof evt.type !== 'string') {
    return parseOpenCodeLine(line)
  }
  if (typeof evt.sessionID === 'string' && !ctx.sessionId) ctx.sessionId = evt.sessionID
  const part = (evt.part ?? {}) as Record<string, unknown>

  const modelId =
    typeof evt.modelID === 'string'
      ? evt.modelID
      : typeof part.modelID === 'string'
        ? part.modelID
        : undefined
  const providerId =
    typeof evt.providerID === 'string'
      ? evt.providerID
      : typeof part.providerID === 'string'
        ? part.providerID
        : undefined
  if (modelId) {
    ctx.reportedModel = providerId ? `${providerId}/${modelId}` : modelId
  }

  switch (evt.type) {
    case 'text': {
      const t = typeof part.text === 'string' ? part.text : ''
      if (!t) return []
      ctx.texts.push(t)
      return [{ kind: 'message', role: 'assistant', text: t, markdown: true }]
    }
    case 'tool_use': {
      const tool = typeof part.tool === 'string' ? part.tool : 'unknown'
      const id =
        typeof part.id === 'string'
          ? part.id
          : typeof part.callID === 'string'
            ? part.callID
            : generateId()
      const state = (part.state ?? {}) as Record<string, unknown>
      return [{ kind: 'tool-call', id, tool, input: state.input ?? part.input ?? {} }]
    }
    case 'step_start':
      return []
    case 'step_finish': {
      const tokens = (part.tokens ?? {}) as Record<string, unknown>
      const tokensIn = num(tokens.input)
      const tokensOut = num(tokens.output)
      ctx.tokensIn += tokensIn
      ctx.tokensOut += tokensOut
      ctx.costUsd += num(part.cost)
      if (tokensIn || tokensOut) return [{ kind: 'cost', tokensIn, tokensOut }]
      return []
    }
    case 'error': {
      const err = (evt.error ?? {}) as Record<string, unknown>
      const data = (err.data ?? {}) as Record<string, unknown>
      const message =
        typeof data.message === 'string' && data.message
          ? data.message
          : typeof err.message === 'string' && err.message
            ? err.message
            : typeof err.name === 'string' && err.name
              ? `OpenCode reported an error (${err.name})`
              : typeof evt.message === 'string' && evt.message
                ? evt.message
                : 'OpenCode reported an error'
      ctx.error = classifyOpenCodeError(message)
      return [
        {
          kind: 'error',
          code: ctx.error.code,
          message,
          recoverable:
            ctx.error.code !== 'quota-exceeded' &&
            ctx.error.code !== 'provider-not-authenticated'
        }
      ]
    }
    default:
      return []
  }
}
