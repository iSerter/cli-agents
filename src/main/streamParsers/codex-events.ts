import type { CliEvent, CliRunError } from '../../common/types'

/**
 * State gathered from `codex exec --json` while it runs. The CLI prints one
 * JSON object per line:
 *
 *   {"type":"thread.started","thread_id":"…"}
 *   {"type":"turn.started"}
 *   {"type":"item.completed","item":{"type":"agent_message","text":"…"}}
 *   {"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}
 *   {"type":"error","message":"…"} / {"type":"turn.failed","error":{"message":"…"}}
 */
export interface CodexParseContext {
  threadId?: string
  lastMessage?: string
  tokensIn: number
  tokensOut: number
  error?: CliRunError
}

export function createCodexParseContext(): CodexParseContext {
  return { tokensIn: 0, tokensOut: 0 }
}

/** Plan limits and 429s: asking again cannot help until the limit resets. */
const QUOTA_TEXT = /usage limit|rate limit|quota|too many requests|429/i

export function classifyCodexError(message: string): CliRunError {
  return { code: QUOTA_TEXT.test(message) ? 'quota-exceeded' : 'unknown', message }
}

export interface CodexLineResult {
  events: CliEvent[]
  unparseable?: boolean
}

export function parseCodexLine(line: string, ctx: CodexParseContext): CodexLineResult {
  const trimmed = line.trim()
  if (!trimmed) return { events: [] }
  let json: any
  try {
    json = JSON.parse(trimmed)
  } catch {
    return { events: [], unparseable: true }
  }
  if (!json || typeof json !== 'object') return { events: [], unparseable: true }

  switch (json.type) {
    case 'thread.started':
      if (typeof json.thread_id === 'string') ctx.threadId = json.thread_id
      return { events: [] }
    case 'item.completed':
    case 'item.updated': {
      const item = json.item ?? {}
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        if (json.type === 'item.completed') ctx.lastMessage = item.text
        return { events: [{ kind: 'message', role: 'assistant', text: item.text, markdown: true }] }
      }
      if (item.type === 'reasoning' && typeof item.text === 'string') {
        return { events: [{ kind: 'thinking', text: item.text }] }
      }
      return { events: [] }
    }
    case 'turn.completed': {
      const usage = json.usage ?? {}
      const tokensIn = Number(usage.input_tokens ?? 0) || 0
      const tokensOut = Number(usage.output_tokens ?? 0) || 0
      ctx.tokensIn += tokensIn
      ctx.tokensOut += tokensOut
      return { events: [{ kind: 'cost', tokensIn, tokensOut }] }
    }
    case 'turn.failed':
    case 'error': {
      const message =
        typeof json.message === 'string'
          ? json.message
          : typeof json.error?.message === 'string'
            ? json.error.message
            : 'Codex session failed'
      ctx.error = classifyCodexError(message)
      return {
        events: [{ kind: 'error', code: ctx.error.code, message, recoverable: ctx.error.code !== 'quota-exceeded' }]
      }
    }
    default:
      return { events: [] }
  }
}
