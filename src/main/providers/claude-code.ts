import type {
  CliAgentProvider,
  CliCapabilities,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from '../../common/types'
import {
  isVersionAtLeast,
  probeVersion,
  whichBinary
} from '../detection'
import { ProcessManager } from '../processManager'
import {
  createStreamParseContext,
  parseClaudeStreamJsonLine
} from '../streamParsers/stream-json'

const MINIMUM_VERSION = '1.0.0'
const BINARY = 'claude'
const DOCS_URL = 'https://docs.claude.com/en/docs/claude-code'
const INSTALL_URL = 'https://docs.anthropic.com/en/docs/claude-code/overview#installation'
const INSTALL_HINT =
  'Install Claude Code globally: `npm install -g @anthropic-ai/claude-code`, then run `claude login`.'

const CAPABILITIES: CliCapabilities = {
  mcp: true,
  streamJson: true,
  abortSignal: true
}

export function prepareClaudeJsonSchema(rawSchema: Record<string, any>): Record<string, any> {
  const schema = { ...rawSchema }
  if (schema.$schema && typeof schema.$schema === 'string' && schema.$schema.includes('2020-12')) {
    schema.$schema = 'http://json-schema.org/draft-07/schema#'
  }
  return schema
}

export class ClaudeCodeProvider implements CliAgentProvider {
  readonly id = 'claude-code' as const
  readonly capabilities = CAPABILITIES
  readonly minimumVersion = MINIMUM_VERSION
  private readonly procs = new ProcessManager()

  async detect(): Promise<DetectionResult> {
    const binary = await whichBinary(BINARY)
    if (!binary) {
      return {
        installed: false,
        authStatus: 'unknown',
        installHint: INSTALL_HINT,
        docsUrl: DOCS_URL,
        installUrl: INSTALL_URL,
        minimumVersion: MINIMUM_VERSION
      }
    }
    const probe = await probeVersion({ binary })
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION)
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      authStatus: 'unknown',
      versionTooOld,
      minimumVersion: MINIMUM_VERSION,
      installHint: versionTooOld
        ? `Claude Code ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Run \`npm install -g @anthropic-ai/claude-code\` to upgrade.`
        : undefined,
      docsUrl: DOCS_URL,
      installUrl: INSTALL_URL
    }
  }

  async run(req: CliRunRequest): Promise<CliRunResult> {
    const started = Date.now()
    const detection = await this.detect()
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: 'error',
        code: 'provider-not-installed',
        message: 'Claude Code is not installed or not on PATH.',
        recoverable: false,
        hint: INSTALL_HINT
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: 'error',
        code: 'provider-version-too-old',
        message: `Claude Code ${detection.version} is older than ${MINIMUM_VERSION}. Upgrade and retry.`,
        recoverable: false,
        hint: detection.installHint
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }

    const isJsonMode = req.outputMode === 'json' || !!req.jsonSchema
    const args = [
      '--print',
      '--output-format',
      isJsonMode ? 'json' : 'stream-json',
      '--verbose',
    ]
    if (req.dangerousSkipPermissions || !isJsonMode) {
      args.push('--dangerously-skip-permissions')
    }
    if (req.allowedTools && req.allowedTools.length > 0) {
      args.push('--allowedTools', req.allowedTools.join(','))
    }
    if (req.jsonSchema) {
      const schema = prepareClaudeJsonSchema(req.jsonSchema)
      args.push('--json-schema', JSON.stringify(schema))
    }
    if (req.resumeSessionId) args.push('--resume', req.resumeSessionId)
    if (req.model) args.push('--model', req.model)
    if (req.effort) args.push('--effort', req.effort)
    if (req.systemPrompt) args.push('--system-prompt', req.systemPrompt)

    req.onEvent({ kind: 'session-start', provider: 'claude-code', model: req.model, cwd: req.cwd })

    let unparseableHits = 0
    let warnedFallback = false
    let warnedSchemaDrift = false
    let tokensIn = 0
    let tokensOut = 0
    let costUsd: number | undefined
    let structuredOutput: any
    let error: CliRunError | undefined
    let sessionId: string | undefined
    let rawStdout = ''
    const parseCtx = createStreamParseContext()

    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          if (isJsonMode) {
            rawStdout += line + '\n'
            return
          }
          const parsed = parseClaudeStreamJsonLine(line, parseCtx)
          if (parsed.unknownType) {
            // Valid JSON we don't model. Note it once and move on — echoing
            // the raw line would splice protocol noise into the artifact.
            if (!warnedSchemaDrift) {
              warnedSchemaDrift = true
              req.onEvent({
                kind: 'message',
                role: 'system',
                text:
                  'Claude Code emitted stream-json event types this build does not recognise; they are being ignored. Consider updating cli-agents.',
                markdown: false
              })
            }
            return
          }
          if (parsed.unparseable) {
            // Not JSON at all — the CLI isn't speaking stream-json, so raw
            // text is the only output we can salvage.
            unparseableHits += 1
            if (!warnedFallback && unparseableHits >= 3) {
              warnedFallback = true
              req.onEvent({
                kind: 'message',
                role: 'system',
                text:
                  'Claude Code is not emitting stream-json; falling back to raw text mode for this session. Consider updating the CLI.',
                markdown: false
              })
            }
            if (warnedFallback) {
              req.onEvent({ kind: 'message', role: 'assistant', text: line, markdown: false })
            }
            return
          }
          for (const ev of parsed.events) {
            if (ev.kind === 'cost') {
              if (ev.tokensIn) tokensIn += ev.tokensIn
              if (ev.tokensOut) tokensOut += ev.tokensOut
            }
            req.onEvent(ev)
          }
        },
        onStderrLine: (line) => {
          if (!line.trim()) return
          req.onEvent({ kind: 'message', role: 'system', text: line, markdown: false })
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: 'error',
            code: 'subprocess-crashed',
            message: `Failed to spawn claude: ${err.message}`,
            recoverable: false
          })
        }
      }
    )

    // Pipe the user prompt via stdin so we don't run into argv length limits.
    try {
      managed.child.stdin.write(req.prompt)
      managed.child.stdin.end()
    } catch {
      // Will surface via close event below.
    }

    const { code, timedOut } = await managed.exit
    const durationMs = Date.now() - started

    if (isJsonMode && rawStdout.trim()) {
      const parsed = parseClaudeJsonOutput(rawStdout)
      structuredOutput = parsed.structuredOutput
      error = parsed.error
      sessionId = parsed.sessionId
      if (parsed.costUsd !== undefined) costUsd = parsed.costUsd
      if (parsed.tokensIn !== undefined) tokensIn = parsed.tokensIn
      if (parsed.tokensOut !== undefined) tokensOut = parsed.tokensOut
    }

    if (timedOut) {
      // The CLI reports a killed session as a bare `error_during_execution`; say why.
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
      error = {
        code: 'cancelled',
        message: `Claude Code session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}`
      }
    }

    req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut })
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: tokensIn || undefined,
      tokensOut: tokensOut || undefined,
      costUsd,
      structuredOutput,
      rawOutput: rawStdout,
      ...(error ? { error } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(timedOut ? { timedOut } : {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelCurrent()
  }
}

export interface ClaudeJsonOutput {
  structuredOutput?: any
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  error?: CliRunError
  sessionId?: string
}

/** Subscription session limits, weekly caps and API 429s all read as a spent quota. */
const QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota/i

/**
 * Classifies an `is_error` result. A quota error (429, or the CLI's "You've
 * hit your session limit" text) cannot be repaired by asking again.
 */
export function classifyClaudeResultError(json: Record<string, any>): CliRunError {
  const status = typeof json.api_error_status === 'number' ? json.api_error_status : undefined
  const text =
    typeof json.result === 'string' && json.result.trim()
      ? json.result.trim()
      : `Claude Code session failed (${json.subtype ?? json.terminal_reason ?? 'unknown error'})`
  const quota = status === 429 || QUOTA_TEXT.test(text)
  return {
    code: quota ? 'quota-exceeded' : 'unknown',
    message: text,
    ...(status !== undefined ? { status } : {})
  }
}

/**
 * Reads `--print --output-format json` stdout. Without `--verbose` the CLI
 * prints one `result` object; with it, current releases print an array of
 * every event, the `result` last. Both shapes are accepted.
 */
export function parseClaudeJsonOutput(rawStdout: string): ClaudeJsonOutput {
  let json: any
  try {
    json = JSON.parse(rawStdout.trim())
  } catch {
    return {}
  }
  // Any event names the session; a killed run may print no result at all.
  const sessionId = Array.isArray(json)
    ? [...json].reverse().find((e) => typeof e?.session_id === 'string')?.session_id
    : typeof json?.session_id === 'string'
      ? json.session_id
      : undefined
  if (Array.isArray(json)) {
    json = [...json].reverse().find((e) => e && typeof e === 'object' && e.type === 'result')
    if (!json) return sessionId ? { sessionId } : {}
  }
  if (!json || typeof json !== 'object') return {}

  const out: ClaudeJsonOutput = sessionId ? { sessionId } : {}
  // On a failed session `result` holds the error text, never an answer.
  if (json.is_error === true) out.error = classifyClaudeResultError(json)
  if (json.structured_output !== undefined) {
    out.structuredOutput = json.structured_output
  } else if (json.result && !out.error) {
    try {
      out.structuredOutput = JSON.parse(json.result)
    } catch {
      out.structuredOutput = json.result
    }
  }
  if (typeof json.total_cost_usd === 'number') out.costUsd = json.total_cost_usd
  if (json.usage) {
    out.tokensIn = json.usage.input_tokens ?? 0
    out.tokensOut = json.usage.output_tokens ?? 0
  }
  return out
}
