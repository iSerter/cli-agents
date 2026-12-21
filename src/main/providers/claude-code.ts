import { randomUUID } from 'node:crypto'
import { extractJsonCandidate } from '../../common/json-extract'
import type {
  CliAgentProvider,
  CliCapabilities,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult,
  ManagedCliRun
} from '../../common/types'
import {
  isVersionAtLeast,
  probeClaudeAuth,
  probeVersion,
  whichBinary
} from '../detection'
import { resolveModelMetadata } from '../modelFamily'
import { ProcessManager } from '../processManager'
import { runWithSchemaValidationAndRepair } from '../schemaValidator'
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

const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep']

export function prepareClaudeJsonSchema(rawSchema: Record<string, any>): Record<string, any> {
  const schema = { ...rawSchema }
  if (schema.$schema && typeof schema.$schema === 'string' && schema.$schema.includes('2020-12')) {
    schema.$schema = 'http://json-schema.org/draft-07/schema#'
  }
  return schema
}

export function buildClaudeArgs(
  req: CliRunRequest,
  opts?: { permissionModeOverride?: string }
): string[] {
  const isJsonMode = req.outputMode === 'json'
  const mode = req.mode ?? 'read-only'
  const args = [
    '--print',
    '--output-format',
    isJsonMode ? 'json' : 'stream-json',
    '--verbose'
  ]

  if (mode === 'read-only') {
    const tools = (req.allowedTools && req.allowedTools.length > 0 ? req.allowedTools : READ_ONLY_TOOLS).join(',')
    args.push(
      '--tools',
      tools,
      '--allowedTools',
      tools,
      '--permission-mode',
      opts?.permissionModeOverride ?? 'dontAsk',
      '--strict-mcp-config'
    )
  } else {
    if (req.dangerousSkipPermissions) {
      args.push('--dangerously-skip-permissions')
    } else {
      args.push('--permission-mode', opts?.permissionModeOverride ?? 'acceptEdits')
    }
    if (req.allowedTools && req.allowedTools.length > 0) {
      args.push('--allowedTools', req.allowedTools.join(','))
    }
  }

  if (req.jsonSchema) {
    const schema = prepareClaudeJsonSchema(req.jsonSchema)
    args.push('--json-schema', JSON.stringify(schema))
  }
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId)
  if (req.model) args.push('--model', req.model)
  if (req.effort) args.push('--effort', req.effort)
  if (req.systemPrompt) args.push('--system-prompt', req.systemPrompt)

  return args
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
    const [probe, auth] = await Promise.all([
      probeVersion({ binary }),
      probeClaudeAuth(binary)
    ])
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION)
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      ...auth,
      versionTooOld,
      minimumVersion: MINIMUM_VERSION,
      installHint: versionTooOld
        ? `Claude Code ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Run \`npm install -g @anthropic-ai/claude-code\` to upgrade.`
        : auth.authStatus === 'missing'
          ? 'Run `claude login` to sign in with your Claude subscription.'
          : undefined,
      docsUrl: DOCS_URL,
      installUrl: INSTALL_URL
    }
  }

  startRun(req: CliRunRequest): ManagedCliRun {
    const runId = randomUUID()
    const runAbort = new AbortController()
    const onParentAbort = (): void => runAbort.abort()
    if (req.signal.aborted) runAbort.abort()
    else req.signal.addEventListener('abort', onParentAbort, { once: true })

    const result = this.run({ ...req, signal: runAbort.signal }).finally(() => {
      req.signal.removeEventListener('abort', onParentAbort)
    })

    return {
      runId,
      result,
      cancel: async () => {
        runAbort.abort()
      }
    }
  }

  async run(req: CliRunRequest): Promise<CliRunResult> {
    return runWithSchemaValidationAndRepair((r) => this.executeOnce(r), req, true)
  }

  private async executeOnce(
    req: CliRunRequest,
    permissionModeOverride?: string
  ): Promise<CliRunResult> {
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
    if (detection.authStatus === 'missing') {
      const error: CliRunError = {
        code: 'provider-not-authenticated',
        message: detection.authDetail ?? 'Claude Code is not signed in. Run `claude login`.'
      }
      req.onEvent({
        kind: 'error',
        code: error.code,
        message: error.message,
        recoverable: false,
        hint: 'Run `claude login` to sign in.'
      })
      return { exitCode: -1, durationMs: Date.now() - started, error }
    }

    const isJsonMode = req.outputMode === 'json'
    const args = buildClaudeArgs(req, { permissionModeOverride })

    req.onEvent({ kind: 'session-start', provider: 'claude-code', model: req.model, cwd: req.cwd })

    let unparseableHits = 0
    let warnedFallback = false
    let warnedSchemaDrift = false
    let tokensIn = 0
    let tokensOut = 0
    let costUsd: number | undefined
    let structuredOutput: any
    let text: string | undefined
    let error: CliRunError | undefined
    let sessionId: string | undefined
    let reportedModel: string | undefined
    let rawStdout = ''
    let rawStderr = ''
    const fallbackLines: string[] = []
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
            unparseableHits += 1
            fallbackLines.push(line)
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
              if (ev.usd !== undefined) costUsd = ev.usd
            }
            req.onEvent(ev)
          }
        },
        onStderrLine: (line) => {
          if (!line.trim()) return
          rawStderr += line + '\n'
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
      text =
        parsed.rawResultText ??
        (parsed.structuredOutput !== undefined
          ? typeof parsed.structuredOutput === 'string'
            ? parsed.structuredOutput
            : JSON.stringify(parsed.structuredOutput)
          : undefined)
      error = parsed.error
      sessionId = parsed.sessionId
      reportedModel = parsed.reportedModel
      if (parsed.costUsd !== undefined) costUsd = parsed.costUsd
      if (parsed.tokensIn !== undefined) tokensIn = parsed.tokensIn
      if (parsed.tokensOut !== undefined) tokensOut = parsed.tokensOut
    } else if (!isJsonMode) {
      sessionId = parseCtx.sessionId
      reportedModel = parseCtx.reportedModel
      error = parseCtx.error
      text =
        parseCtx.finalText ??
        (parseCtx.assistantChunks.length > 0
          ? parseCtx.assistantChunks.join('\n')
          : fallbackLines.length > 0
            ? fallbackLines.join('\n')
            : undefined)
      if (parseCtx.structuredOutput !== undefined) {
        structuredOutput = parseCtx.structuredOutput
        if (!text) {
          text =
            typeof structuredOutput === 'string'
              ? structuredOutput
              : JSON.stringify(structuredOutput)
        }
      } else if (req.jsonSchema && text && !error) {
        const extracted = extractJsonCandidate(text)
        structuredOutput = extracted !== undefined ? extracted : text
      }
    }

    // L1 fallback: if `--permission-mode plan` restricted output without any answer
    // in read-only mode, retry once with `--permission-mode dontAsk` while keeping
    // `--tools Read,Glob,Grep --strict-mcp-config` in place.
    if (
      (req.mode ?? 'read-only') === 'read-only' &&
      !permissionModeOverride &&
      !timedOut &&
      !req.signal.aborted &&
      !text &&
      structuredOutput === undefined &&
      /permission.*plan|plan mode/i.test(`${error?.message ?? ''}\n${rawStderr}`)
    ) {
      return this.executeOnce(req, 'dontAsk')
    }

    if (!error && code !== 0 && rawStderr.trim()) {
      error = classifyClaudeResultError({ is_error: true, result: rawStderr.trim() })
    }

    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
      error = {
        code: 'cancelled',
        message: `Claude Code session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}`
      }
      structuredOutput = undefined
    }

    const modelMeta = resolveModelMetadata('claude-code', req.model, reportedModel)

    req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut && !error })
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: tokensIn || undefined,
      tokensOut: tokensOut || undefined,
      costUsd,
      ...(text !== undefined ? { text } : {}),
      structuredOutput,
      rawOutput: rawStdout,
      ...modelMeta,
      ...(error ? { error } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(timedOut ? { timedOut } : {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelAll()
  }
}

export interface ClaudeJsonOutput {
  structuredOutput?: any
  rawResultText?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  error?: CliRunError
  sessionId?: string
  reportedModel?: string
}

const QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota/i
const AUTH_TEXT = /not logged in|please run `?(?:claude )?login|authentication failed|unauthorized|invalid api key|invalid oauth/i

export function classifyClaudeResultError(json: Record<string, any>): CliRunError {
  const status = typeof json.api_error_status === 'number' ? json.api_error_status : undefined
  const text =
    typeof json.result === 'string' && json.result.trim()
      ? json.result.trim()
      : `Claude Code session failed (${json.subtype ?? json.terminal_reason ?? 'unknown error'})`
  const quota = status === 429 || QUOTA_TEXT.test(text)
  const unauth = !quota && (status === 401 || AUTH_TEXT.test(text))
  return {
    code: quota ? 'quota-exceeded' : unauth ? 'provider-not-authenticated' : 'unknown',
    message: text,
    ...(status !== undefined ? { status } : {})
  }
}

export function parseClaudeJsonOutput(rawStdout: string): ClaudeJsonOutput {
  let json: any
  try {
    json = JSON.parse(rawStdout.trim())
  } catch {
    return {}
  }
  const sessionId = Array.isArray(json)
    ? [...json].reverse().find((e) => typeof e?.session_id === 'string')?.session_id
    : typeof json?.session_id === 'string'
      ? json.session_id
      : undefined
  const initModel = Array.isArray(json)
    ? json.find((e) => typeof e?.model === 'string')?.model ??
      [...json].reverse().find((e) => typeof e?.message?.model === 'string')?.message?.model
    : undefined

  if (Array.isArray(json)) {
    json = [...json].reverse().find((e) => e && typeof e === 'object' && e.type === 'result')
    if (!json) {
      return {
        ...(sessionId ? { sessionId } : {}),
        ...(initModel ? { reportedModel: initModel } : {})
      }
    }
  }
  if (!json || typeof json !== 'object') return {}

  const usageModels =
    json.modelUsage && typeof json.modelUsage === 'object' ? Object.keys(json.modelUsage) : []
  const reportedModel =
    typeof json.model === 'string'
      ? json.model
      : initModel ?? (usageModels.length > 0 ? usageModels[0] : undefined)

  const out: ClaudeJsonOutput = {
    ...(sessionId ? { sessionId } : {}),
    ...(reportedModel ? { reportedModel } : {})
  }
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
