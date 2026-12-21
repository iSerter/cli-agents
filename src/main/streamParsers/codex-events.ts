import type { CliEvent, CliRunError } from '../../common/types'

export interface CodexParseContext {
  threadId?: string
  reportedModel?: string
  lastMessage?: string
  tokensIn: number
  tokensOut: number
  error?: CliRunError
}

export function createCodexParseContext(): CodexParseContext {
  return { tokensIn: 0, tokensOut: 0 }
}

const QUOTA_TEXT = /usage limit|rate limit|quota|too many requests|429/i
const AUTH_TEXT = /not logged in|unauthenticated|unauthorized|401|authentication|codex login|missing credentials/i

export function classifyCodexError(message: string): CliRunError {
  if (QUOTA_TEXT.test(message)) {
    return { code: 'quota-exceeded', message }
  }
  if (AUTH_TEXT.test(message)) {
    return { code: 'provider-not-authenticated', message }
  }
  return { code: 'unknown', message }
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

  if (typeof json.model === 'string' && json.model) {
    ctx.reportedModel = json.model
  }

  switch (json.type) {
    case 'thread.started':
    case 'session.configured':
      if (typeof json.thread_id === 'string') ctx.threadId = json.thread_id
      return { events: [] }
    case 'item.completed':
    case 'item.updated':
    case 'item.started': {
      const item = json.item ?? {}
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        if (json.type === 'item.completed') ctx.lastMessage = item.text
        return { events: [{ kind: 'message', role: 'assistant', text: item.text, markdown: true }] }
      }
      if (item.type === 'reasoning' && typeof item.text === 'string') {
        return { events: [{ kind: 'thinking', text: item.text }] }
      }
      if (
        (item.type === 'command_execution' || item.type === 'mcp_tool_call' || item.type === 'file_change') &&
        json.type === 'item.started'
      ) {
        const id = String(item.id ?? `codex-${Date.now()}`)
        const tool = String(item.tool ?? item.type)
        return {
          events: [
            {
              kind: 'tool-call',
              id,
              tool,
              input: item.command ? { command: item.command } : (item.arguments ?? item)
            }
          ]
        }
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
        events: [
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
    }
    default:
      return { events: [] }
  }
}
