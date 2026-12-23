import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  probeAntigravityAuth,
  probeVersion,
  whichBinary
} from '../detection'
import { resolveModelMetadata } from '../modelFamily'
import { ProcessManager } from '../processManager'
import { runWithSchemaValidationAndRepair } from '../schemaValidator'
import {
  classifyAntigravityError,
  createAntigravityParseContext,
  parseAntigravityStreamJsonLine
} from '../streamParsers/antigravity-events'

const MINIMUM_VERSION = '1.0.0'
const BINARY = 'agy'
const DOCS_URL = 'https://antigravity.google/docs'
const INSTALL_URL = 'https://antigravity.google/docs/cli/reference'
const INSTALL_HINT = `Install Antigravity CLI from ${DOCS_URL} and run \`agy login\` to authenticate.`

const CAPABILITIES: CliCapabilities = {
  mcp: true,
  streamJson: true,
  abortSignal: true
}

/**
 * Shell commands a read-only run may use. Headless agy denies any command that
 * no rule allows and then ends the turn with an empty response. It has no
 * built-in search tool, so without these it cannot explore a repository.
 */
const READ_ONLY_COMMANDS = [
  'cat',
  'find',
  'git grep',
  'git ls-files',
  'grep',
  'head',
  'ls',
  'rg',
  'tail',
  'wc'
]

export function buildAntigravityArgs(req: CliRunRequest, promptFile: string): string[] {
  const isJsonMode = req.outputMode === 'json'
  const mode = req.mode ?? 'read-only'
  const args: string[] = [
    '--output-format',
    isJsonMode ? 'json' : 'stream-json',
    '--no-server',
    '--disable-slash-commands'
  ]

  if (mode === 'read-only') {
    args.push('--mode', 'plan', '--sandbox')
    args.push(
      '--settings',
      JSON.stringify({ permissions: { allow: READ_ONLY_COMMANDS.map((c) => `command(${c})`) } })
    )
  } else {
    if (req.dangerousSkipPermissions) {
      args.push('--mode', 'auto', '--dangerously-skip-permissions')
    } else {
      args.push('--mode', 'accept-edits', '--sandbox')
    }
  }

  if (req.jsonSchema) {
    args.push('--json-schema', JSON.stringify(req.jsonSchema))
  }
  if (req.model) args.push('--model', req.model)
  if (req.effort) args.push('--effort', req.effort)
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId)

  const readOnlyNote =
    mode === 'read-only'
      ? `This is a read-only session. The only shell commands permitted are: ${READ_ONLY_COMMANDS.join(', ')}. Any other command, output redirection or sandbox bypass is denied and ends the session without an answer. `
      : ''
  args.push('-p', `${readOnlyNote}Please read and follow the instructions in ${promptFile}`)
  return args
}

export class AntigravityProvider implements CliAgentProvider {
  readonly id = 'antigravity' as const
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
      probeAntigravityAuth(binary)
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
        ? `Antigravity CLI ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Update and retry.`
        : auth.authStatus === 'missing'
          ? 'Run `agy login` to sign in with your Google subscription.'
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

  private async executeOnce(req: CliRunRequest): Promise<CliRunResult> {
    const started = Date.now()
    const detection = await this.detect()
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: 'error',
        code: 'provider-not-installed',
        message: 'Antigravity CLI (agy) is not installed or not on PATH.',
        recoverable: false,
        hint: INSTALL_HINT
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: 'error',
        code: 'provider-version-too-old',
        message: `Antigravity CLI ${detection.version} is older than ${MINIMUM_VERSION}.`,
        recoverable: false,
        hint: detection.installHint
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.authStatus === 'missing') {
      const error: CliRunError = {
        code: 'provider-not-authenticated',
        message: detection.authDetail ?? 'Antigravity CLI is not signed in. Run `agy login`.'
      }
      req.onEvent({
        kind: 'error',
        code: error.code,
        message: error.message,
        recoverable: false,
        hint: 'Run `agy login` to sign in.'
      })
      return { exitCode: -1, durationMs: Date.now() - started, error }
    }

    const composedPrompt = req.systemPrompt
      ? `${req.systemPrompt}\n\n---\n\n${req.prompt}`
      : req.prompt

    const privateTmpDir = await mkdtemp(join(tmpdir(), 'cli-agents-agy-'))
    await chmod(privateTmpDir, 0o700).catch(() => {})
    const promptFile = join(privateTmpDir, 'prompt.txt')
    await writeFile(promptFile, composedPrompt, { encoding: 'utf-8', mode: 0o600 })

    const isJsonMode = req.outputMode === 'json'
    const args = buildAntigravityArgs(req, promptFile)

    req.onEvent({
      kind: 'session-start',
      provider: 'antigravity',
      model: req.model,
      cwd: req.cwd
    })

    let tokensIn = 0
    let tokensOut = 0
    let structuredOutput: any
    let text: string | undefined
    let error: CliRunError | undefined
    let sessionId: string | undefined
    let reportedModel: string | undefined
    let rawStdout = ''
    let rawStderr = ''
    const unparsedLines: string[] = []
    const parseCtx = createAntigravityParseContext()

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
          rawStdout += line + '\n'
          const parsed = parseAntigravityStreamJsonLine(line, parseCtx)
          if (parsed.unparseable) {
            if (line.trim()) {
              unparsedLines.push(line)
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
          rawStderr += line + '\n'
          req.onEvent({ kind: 'message', role: 'system', text: line, markdown: false })
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: 'error',
            code: 'subprocess-crashed',
            message: `Failed to spawn agy: ${err.message}`,
            recoverable: false
          })
        }
      }
    )

    managed.child.stdin.end()

    try {
      const { code, timedOut } = await managed.exit
      const durationMs = Date.now() - started

      if (isJsonMode && rawStdout.trim()) {
        try {
          const json = JSON.parse(rawStdout.trim())
          const root = json.result && typeof json.result === 'object' ? json.result : json
          if (typeof root.conversation_id === 'string') sessionId = root.conversation_id
          else if (typeof json.conversation_id === 'string') sessionId = json.conversation_id
          if (typeof root.model === 'string') reportedModel = root.model
          else if (typeof json.model === 'string') reportedModel = json.model

          const status = typeof root.status === 'string' ? root.status : ''
          if (status && status !== 'SUCCESS') {
            const errText =
              typeof root.error_message === 'string'
                ? root.error_message
                : typeof root.error === 'string'
                  ? root.error
                  : typeof json.error === 'string'
                    ? json.error
                    : `Antigravity run completed with status: ${status}`
            error = classifyAntigravityError(errText)
          } else if (typeof json.error === 'string') {
            error = classifyAntigravityError(json.error)
          }

          if (!error) {
            if (typeof root.response === 'string') text = root.response
            else if (typeof json.response === 'string') text = json.response

            if (root.structured_output !== undefined) {
              structuredOutput = root.structured_output
            } else if (json.structured_output !== undefined) {
              structuredOutput = json.structured_output
            } else if (text) {
              const extracted = extractJsonCandidate(text)
              structuredOutput = extracted !== undefined ? extracted : text
            }
          }

          const usage = root.usage ?? json.usage
          if (usage) {
            tokensIn = usage.input_tokens ?? 0
            tokensOut = usage.output_tokens ?? 0
          }
        } catch {
          // If CLI printed NDJSON lines even in json mode, salvage via stream parser.
          for (const ln of rawStdout.split(/\r?\n/)) {
            parseAntigravityStreamJsonLine(ln, parseCtx)
          }
          sessionId = parseCtx.conversationId
          reportedModel = parseCtx.reportedModel
          error = parseCtx.error
          text = parseCtx.finalText ?? (parseCtx.deltaTexts.join('') || undefined)
          if (text && !error) {
            structuredOutput = extractJsonCandidate(text) ?? text
          }
        }
      } else if (!isJsonMode) {
        sessionId = parseCtx.conversationId
        reportedModel = parseCtx.reportedModel
        error = parseCtx.error
        text =
          parseCtx.finalText ??
          (parseCtx.deltaTexts.length > 0
            ? parseCtx.deltaTexts.join('')
            : unparsedLines.length > 0
              ? unparsedLines.join('\n')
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

      if (!error && code !== 0) {
        const msg = rawStderr.trim() || `Antigravity CLI exited with code ${code}`
        error = classifyAntigravityError(msg)
      }

      if (timedOut) {
        const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
        error = {
          code: 'cancelled',
          message: `Antigravity CLI session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}`
        }
        structuredOutput = undefined
      }

      const modelMeta = resolveModelMetadata('antigravity', req.model, reportedModel)

      req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut && !error })
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: tokensIn || undefined,
        tokensOut: tokensOut || undefined,
        ...(text !== undefined ? { text } : {}),
        structuredOutput,
        rawOutput: rawStdout,
        ...modelMeta,
        ...(error ? { error } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(timedOut ? { timedOut } : {})
      }
    } finally {
      await rm(privateTmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelAll()
  }
}
