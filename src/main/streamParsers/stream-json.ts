import type { AgentErrorCode } from '../../common/external-types'
import type { CliEvent, CliRunError } from '../../common/types'

export interface ParseOutcome {
  events: CliEvent[]
  /** True when the line wasn't valid JSON at all. Caller may fall back to raw text mode. */
  unparseable?: boolean
  /**
   * True when the line *was* valid JSON but carried a `type` we don't model.
   */
  unknownType?: boolean
}

export interface StreamParseContext {
  toolNames: Map<string, string>
  sessionId?: string
  reportedModel?: string
  finalText?: string
  structuredOutput?: unknown
  assistantChunks: string[]
  error?: CliRunError
}

export function createStreamParseContext(): StreamParseContext {
  return { toolNames: new Map(), assistantChunks: [] }
}

const IGNORED_TYPES = new Set([
  'rate_limit_event',
  'stream_event',
  'control_request',
  'control_response',
  'summary'
])

const QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota|too many requests/i
const AUTH_TEXT = /not logged in|please run `?(?:claude )?login|authentication failed|unauthorized|invalid oauth|401/i

export function classifyClaudeStreamError(
  subtype: unknown,
  message: string,
  apiStatus?: number
): AgentErrorCode {
  const s = typeof subtype === 'string' ? subtype : ''
  if (s.includes('max_turns') || s.includes('max_tokens')) return 'context-overflow'
  if (apiStatus === 429 || QUOTA_TEXT.test(message)) return 'quota-exceeded'
  if (s.includes('rate')) return 'rate-limited'
  if (apiStatus === 401 || AUTH_TEXT.test(message)) return 'provider-not-authenticated'
  return 'unknown'
}

export function parseClaudeStreamJsonLine(
  line: string,
  ctx?: StreamParseContext
): ParseOutcome {
  const trimmed = line.trim()
  if (!trimmed) return { events: [] }
  let payload: unknown
  try {
    payload = JSON.parse(trimmed)
  } catch {
    return { events: [], unparseable: true }
  }
  if (!payload || typeof payload !== 'object') return { events: [], unparseable: true }
  const evt = payload as Record<string, unknown>
  const type = typeof evt.type === 'string' ? evt.type : ''

  if (ctx) {
    if (typeof evt.session_id === 'string' && evt.session_id) {
      ctx.sessionId = evt.session_id
    }
    if (typeof evt.model === 'string' && evt.model) {
      ctx.reportedModel = evt.model
    }
  }

  if (IGNORED_TYPES.has(type)) return { events: [] }

  switch (type) {
    case 'system': {
      if (typeof evt.error === 'string') {
        const err: CliRunError = { code: 'subprocess-crashed', message: String(evt.error) }
        if (ctx) ctx.error = err
        return {
          events: [
            {
              kind: 'error',
              code: 'subprocess-crashed',
              message: String(evt.error),
              recoverable: false
            }
          ]
        }
      }
      return { events: [] }
    }
    case 'assistant':
    case 'message': {
      if (
        ctx &&
        evt.message &&
        typeof evt.message === 'object' &&
        typeof (evt.message as Record<string, unknown>).model === 'string'
      ) {
        ctx.reportedModel = (evt.message as Record<string, unknown>).model as string
      }
      const envelope = evt.message ?? evt.content ?? evt.text
      const blocks = contentBlocks(envelope)
      if (blocks) {
        const evs = assistantBlockEvents(blocks, ctx)
        for (const e of evs) {
          if (e.kind === 'message' && e.role === 'assistant') ctx?.assistantChunks.push(e.text)
        }
        return { events: evs }
      }
      const text = extractText(envelope)
      if (!text) return { events: [] }
      ctx?.assistantChunks.push(text)
      return {
        events: [{ kind: 'message', role: 'assistant', text, markdown: true }]
      }
    }
    case 'user': {
      const blocks = contentBlocks(evt.message ?? evt.content)
      if (!blocks) return { events: [] }
      return { events: userBlockEvents(blocks, ctx) }
    }
    case 'tool_use':
    case 'tool-use': {
      const id = String(evt.id ?? evt.tool_use_id ?? generateId())
      const tool = String(evt.name ?? evt.tool ?? 'unknown')
      const input = evt.input ?? evt.arguments ?? {}
      ctx?.toolNames.set(id, tool)
      return { events: [{ kind: 'tool-call', id, tool, input }] }
    }
    case 'tool_result':
    case 'tool-result': {
      const id = String(evt.tool_use_id ?? evt.id ?? generateId())
      const tool = String(evt.name ?? evt.tool ?? ctx?.toolNames.get(id) ?? 'unknown')
      const output = evt.content ?? evt.output ?? null
      const ok = evt.is_error !== true && evt.error == null
      return { events: [{ kind: 'tool-result', id, tool, output, ok }] }
    }
    case 'thinking': {
      const text = extractText(evt.message ?? evt.content ?? evt.text) ?? ''
      if (!text) return { events: [] }
      return { events: [{ kind: 'thinking', text }] }
    }
    case 'result':
    case 'final': {
      const events: CliEvent[] = []
      const text = extractText(evt.result ?? evt.message ?? evt.content ?? evt.text)
      const isErr = evt.is_error === true || (typeof evt.subtype === 'string' && evt.subtype !== 'success')
      if (ctx) {
        if (evt.structured_output !== undefined) {
          ctx.structuredOutput = evt.structured_output
        }
        if (!ctx.reportedModel && evt.modelUsage && typeof evt.modelUsage === 'object') {
          const models = Object.keys(evt.modelUsage as Record<string, unknown>)
          if (models.length > 0) ctx.reportedModel = models[0]
        }
      }
      if (text && !isErr && ctx) {
        ctx.finalText = text
      }
      if (text) {
        events.push({ kind: 'message', role: 'assistant', text, markdown: true, final: true })
      }
      if (isErr) {
        const apiStatus = typeof evt.api_error_status === 'number' ? evt.api_error_status : undefined
        const msg = text || `Claude Code ended with "${String(evt.subtype ?? 'error')}"`
        const code = classifyClaudeStreamError(evt.subtype, msg, apiStatus)
        if (ctx) {
          ctx.error = { code, message: msg, ...(apiStatus !== undefined ? { status: apiStatus } : {}) }
        }
        events.push({
          kind: 'error',
          code,
          message: msg,
          recoverable: false
        })
      }
      const usage = evt.usage as Record<string, unknown> | undefined
      const usdRaw = numOrUndef(evt.cost_usd ?? evt.total_cost_usd)
      if (usage || usdRaw != null) {
        const tokensIn = numOrUndef(usage?.input_tokens)
        const tokensOut = numOrUndef(usage?.output_tokens)
        const cacheRead = numOrUndef(usage?.cache_read_input_tokens)
        const cacheCreate = numOrUndef(usage?.cache_creation_input_tokens)
        const subParts: string[] = []
        if (cacheRead) subParts.push(`cache read ${cacheRead} tok`)
        if (cacheCreate) subParts.push(`cache wrote ${cacheCreate} tok`)
        const subQuota = typeof evt.subscription_usage === 'string' ? evt.subscription_usage : null
        if (subQuota) subParts.push(subQuota)
        if (tokensIn || tokensOut || usdRaw != null || subParts.length > 0) {
          events.push({
            kind: 'cost',
            tokensIn,
            tokensOut,
            usd: usdRaw,
            subscriptionUsage: subParts.length > 0 ? subParts.join(', ') : undefined
          })
        }
      }
      return { events }
    }
    case 'error': {
      const message = String(evt.message ?? evt.error ?? 'CLI returned an error')
      const code = classifyClaudeStreamError(undefined, message)
      if (ctx) ctx.error = { code, message }
      return {
        events: [{ kind: 'error', code, message, recoverable: false }]
      }
    }
    default:
      return { events: [], unknownType: true }
  }
}

function assistantBlockEvents(
  blocks: Record<string, unknown>[],
  ctx?: StreamParseContext
): CliEvent[] {
  const events: CliEvent[] = []
  const textParts: string[] = []
  for (const block of blocks) {
    const kind = typeof block.type === 'string' ? block.type : ''
    if (kind === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (kind === 'thinking') {
      const text = typeof block.thinking === 'string' ? block.thinking : extractText(block.text)
      if (text) events.push({ kind: 'thinking', text })
    } else if (kind === 'tool_use') {
      const id = String(block.id ?? generateId())
      const tool = String(block.name ?? 'unknown')
      ctx?.toolNames.set(id, tool)
      events.push({ kind: 'tool-call', id, tool, input: block.input ?? {} })
    }
  }
  const text = textParts.join('')
  if (text.trim()) {
    events.unshift({ kind: 'message', role: 'assistant', text, markdown: true })
  }
  return events
}

function userBlockEvents(
  blocks: Record<string, unknown>[],
  ctx?: StreamParseContext
): CliEvent[] {
  const events: CliEvent[] = []
  for (const block of blocks) {
    if (block.type !== 'tool_result') continue
    const id = String(block.tool_use_id ?? generateId())
    events.push({
      kind: 'tool-result',
      id,
      tool: ctx?.toolNames.get(id) ?? 'unknown',
      output: block.content ?? null,
      ok: block.is_error !== true
    })
  }
  return events
}

function contentBlocks(value: unknown): Record<string, unknown>[] | null {
  if (!value || typeof value !== 'object') return null
  const obj = value as Record<string, unknown>
  const content = Array.isArray(obj) ? obj : obj.content
  if (!Array.isArray(content)) return null
  const blocks = content.filter(
    (item): item is Record<string, unknown> =>
      !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).type === 'string'
  )
  return blocks.length > 0 ? blocks : null
}

function extractText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === 'string') parts.push(item)
      else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        if (typeof obj.text === 'string') parts.push(obj.text)
      }
    }
    return parts.join('') || undefined
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (typeof obj.text === 'string') return obj.text
    if (typeof obj.content === 'string') return obj.content
    if (Array.isArray(obj.content)) return extractText(obj.content)
  }
  return undefined
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

let _counter = 0
function generateId(): string {
  _counter = (_counter + 1) % 1_000_000
  return `cli-${Date.now()}-${_counter}`
}
