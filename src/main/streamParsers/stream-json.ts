import type { CliEvent } from '../../common/types'

/**
 * Claude Code's `--output-format stream-json --verbose` emits one JSON object
 * per line. The real schema wraps model turns in Anthropic message envelopes:
 *
 *   {"type":"system","subtype":"init",...}
 *   {"type":"assistant","message":{"role":"assistant","content":[
 *      {"type":"text","text":"..."},{"type":"tool_use","id":"toolu_…","name":"Bash","input":{…}}]}}
 *   {"type":"user","message":{"role":"user","content":[
 *      {"type":"tool_result","tool_use_id":"toolu_…","content":"…","is_error":true}]}}
 *   {"type":"rate_limit_event",...}
 *   {"type":"result","subtype":"success","result":"<final answer>","total_cost_usd":…,"usage":{…}}
 *
 * Only the `result` line carries the finished answer — the `assistant` lines
 * are intermediate turns and the `user` lines are tool-result echoes. Both are
 * useful to *show* in the activity feed but must never be concatenated into a
 * stage artifact, which is why the final message is tagged `final: true`.
 *
 * Reference: https://docs.claude.com/en/docs/claude-code (stream-json
 * output format section).
 */
export interface ParseOutcome {
  events: CliEvent[]
  /** True when the line wasn't valid JSON at all. Caller may fall back to raw text mode. */
  unparseable?: boolean
  /**
   * True when the line *was* valid JSON but carried a `type` we don't model.
   * Distinct from `unparseable`: schema drift is safe to ignore, whereas
   * non-JSON means the CLI isn't speaking stream-json and raw text is all we get.
   */
  unknownType?: boolean
}

/**
 * Per-run state. Tool results arrive in a later line than the tool call, and
 * only carry `tool_use_id`, so we remember the id→name mapping to label them.
 * Create one per subprocess run; omit it and tool results are labelled `unknown`.
 */
export interface StreamParseContext {
  toolNames: Map<string, string>
}

export function createStreamParseContext(): StreamParseContext {
  return { toolNames: new Map() }
}

/** Event line types that are informational only and carry nothing we surface. */
const IGNORED_TYPES = new Set([
  'rate_limit_event',
  'stream_event',
  'control_request',
  'control_response',
  'summary'
])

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

  if (IGNORED_TYPES.has(type)) return { events: [] }

  switch (type) {
    case 'system': {
      // Initial handshake / session metadata. Ignore unless it carries an error.
      if (typeof evt.error === 'string') {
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
      const envelope = evt.message ?? evt.content ?? evt.text
      const blocks = contentBlocks(envelope)
      if (blocks) return { events: assistantBlockEvents(blocks, ctx) }
      // Legacy/flat shape: the whole envelope is the text.
      const text = extractText(envelope)
      if (!text) return { events: [] }
      return {
        events: [{ kind: 'message', role: 'assistant', text, markdown: true }]
      }
    }
    case 'user': {
      // Tool-result echoes fed back to the model. Never assistant output.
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
      // The finished answer lives in `result` on modern builds; older/other
      // shapes used `message`/`content`/`text`.
      const text = extractText(evt.result ?? evt.message ?? evt.content ?? evt.text)
      if (text) {
        events.push({ kind: 'message', role: 'assistant', text, markdown: true, final: true })
      }
      if (evt.is_error === true || (typeof evt.subtype === 'string' && evt.subtype !== 'success')) {
        events.push({
          kind: 'error',
          code: errorCodeForSubtype(evt.subtype),
          message: text || `Claude Code ended with "${String(evt.subtype ?? 'error')}"`,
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
        // subscriptionUsage is a free-form string. Claude Pro/Max users
        // pay no per-token cost; surface cache stats and any reported quota
        // string so the UI can show "subscription quota used" instead of $.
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
      return {
        events: [{ kind: 'error', code: 'unknown', message, recoverable: false }]
      }
    }
    default:
      // Valid JSON, unmodelled `type` — schema drift. Ignore it; do NOT let the
      // caller dump the raw line into the transcript.
      return { events: [], unknownType: true }
  }
}

/** Content blocks of an assistant turn: text, thinking, and tool calls. */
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

/** Content blocks of a `user` turn — in practice, tool results fed back in. */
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

/**
 * Returns the `content` array of an Anthropic message envelope, or null when
 * the value isn't one (a bare string, or `content` given as a plain string).
 */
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

function errorCodeForSubtype(subtype: unknown): 'context-overflow' | 'rate-limited' | 'unknown' {
  const s = typeof subtype === 'string' ? subtype : ''
  if (s.includes('max_turns') || s.includes('max_tokens')) return 'context-overflow'
  if (s.includes('rate')) return 'rate-limited'
  return 'unknown'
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
