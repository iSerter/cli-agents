import type { CliEvent, CliRunError } from '../../common/types'

const TOOL_LINE = /^\[tool:([^\]]+)\]\s*(.*)$/i
const ERROR_LINE = /^(?:error|fatal)[:\s]+(.+)$/i

let _counter = 0
function generateId(): string {
  _counter = (_counter + 1) % 1_000_000
  return `gemini-${Date.now()}-${_counter}`
}

/**
 * Gemini CLI streams human-readable text with occasional structured prefixes
 * for tool calls and errors. We parse the well-known prefixes and treat
 * everything else as assistant message text.
 *
 * Loose by design — Gemini CLI's exact output format varies by version.
 * Parse errors are non-fatal: unrecognised lines surface as raw assistant
 * messages so the user can still see what the agent did.
 */
export function parseGeminiLine(line: string): CliEvent[] {
  const text = line.trim()
  if (!text) return []

  const toolMatch = TOOL_LINE.exec(text)
  if (toolMatch) {
    const tool = toolMatch[1].trim()
    const rest = toolMatch[2].trim()
    const id = generateId()
    if (rest.startsWith('->') || /^result/i.test(rest)) {
      const output = rest.replace(/^->|^result[:\s]+/i, '').trim()
      return [{ kind: 'tool-result', id, tool, output, ok: true }]
    }
    return [{ kind: 'tool-call', id, tool, input: rest }]
  }

  const errMatch = ERROR_LINE.exec(text)
  if (errMatch) {
    return [
      {
        kind: 'error',
        code: 'unknown',
        message: errMatch[1],
        recoverable: false
      }
    ]
  }

  return [{ kind: 'message', role: 'assistant', text, markdown: false }]
}

/** Plan limits and 429s: asking again cannot help until the limit resets. */
const GEMINI_QUOTA_TEXT = /rate limit|quota|too many requests|429|resource_exhausted/i

/** The CLI cannot sign in (Google ended support for the client, the login expired): asking again cannot help. */
const GEMINI_AUTH_TEXT = /IneligibleTierError|Error authenticating|no longer supported|UNAUTHENTICATED|not logged in|please (?:log ?in|sign in)|invalid api key/i

export function classifyGeminiError(message: string, status?: number): CliRunError {
  if (GEMINI_AUTH_TEXT.test(message)) {
    return { code: 'provider-not-authenticated', message, ...(status !== undefined ? { status } : {}) }
  }
  const quota = status === 429 || GEMINI_QUOTA_TEXT.test(message)
  return { code: quota ? 'quota-exceeded' : 'unknown', message, ...(status !== undefined ? { status } : {}) }
}

export interface GeminiJsonOutput {
  /** The model's final answer text (itself usually schema JSON). */
  response?: string
  tokensIn?: number
  tokensOut?: number
  error?: CliRunError
  sessionId?: string
}

/**
 * Reads `gemini --output-format json` stdout: a single object with the
 * model's `response`, per-model token `stats`, an `error` object on failure
 * and a `session_id`. Never throws — unparseable output yields `{}` and the
 * caller reports "no output".
 */
export function parseGeminiJsonOutput(rawStdout: string): GeminiJsonOutput {
  let json: any
  try {
    json = JSON.parse(rawStdout.trim())
  } catch {
    return {}
  }
  if (!json || typeof json !== 'object') return {}
  const out: GeminiJsonOutput = {}
  if (typeof json.session_id === 'string' && json.session_id) out.sessionId = json.session_id
  if (json.error && typeof json.error === 'object') {
    const message =
      typeof json.error.message === 'string' && json.error.message
        ? json.error.message
        : 'Gemini CLI session failed'
    out.error = classifyGeminiError(message, typeof json.error.code === 'number' ? json.error.code : undefined)
  }
  const models = json.stats?.models
  if (models && typeof models === 'object') {
    let tokensIn = 0
    let tokensOut = 0
    for (const entry of Object.values(models)) {
      const tokens = (entry as Record<string, any>)?.tokens
      if (!tokens || typeof tokens !== 'object') continue
      if (typeof tokens.prompt === 'number') tokensIn += tokens.prompt
      if (typeof tokens.candidates === 'number') tokensOut += tokens.candidates
      else if (typeof tokens.total === 'number' && typeof tokens.prompt === 'number') {
        tokensOut += Math.max(0, tokens.total - tokens.prompt)
      }
    }
    if (tokensIn) out.tokensIn = tokensIn
    if (tokensOut) out.tokensOut = tokensOut
  }
  if (typeof json.response === 'string' && json.response.trim()) out.response = json.response
  return out
}
