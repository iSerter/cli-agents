import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractJsonCandidate } from '../../common/json-extract'
import type {
  CliAgentProvider,
  CliCapabilities,
  CliExecutionMode,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult,
  ManagedCliRun
} from '../../common/types'
import {
  isVersionAtLeast,
  probeOpenCodeAuth,
  probeVersion,
  whichBinary
} from '../detection'
import { resolveModelMetadata } from '../modelFamily'
import { ProcessManager } from '../processManager'
import { runWithSchemaValidationAndRepair } from '../schemaValidator'
import {
  classifyOpenCodeError,
  createOpenCodeJsonContext,
  parseOpenCodeJsonLine
} from '../streamParsers/opencode-events'

const MINIMUM_VERSION = '0.1.0'
const BINARY = 'opencode'
const DOCS_URL = 'https://opencode.ai'
const INSTALL_URL = 'https://opencode.ai/docs/getting-started'
const INSTALL_HINT = `Install OpenCode from ${DOCS_URL} and run \`opencode auth login\` to verify.`

const CAPABILITIES: CliCapabilities = {
  mcp: true,
  streamJson: true,
  abortSignal: true
}

/**
 * Builds an isolated OpenCode V2 configuration object written to
 * `<perRunTmp>/xdg-config/opencode/opencode.json` (`XDG_CONFIG_HOME`).
 *
 * Verified against OpenCode v2.5.1 (`opencode debug agents --standalone` and
 * `opencode debug paths`):
 * - `XDG_CONFIG_HOME` overrides `~/.config/opencode` while preserving
 *   credentials stored in `XDG_DATA_HOME` (`~/.local/share/opencode`).
 * - Replaces `.env: ask` with `deny` so headless runs never hang waiting for a prompt.
 * - In `read-only` mode, denies `edit`, `write`, `patch`, `shell`, `bash`,
 *   `webfetch`, `websearch`, `browser`, `question`, and disables external MCP servers.
 */
export function buildOpenCodeIsolatedConfig(mode: CliExecutionMode): Record<string, unknown> {
  if (mode === 'read-only') {
    return {
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: {} },
      permissions: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'read', resource: '*.env', effect: 'deny' },
        { action: 'read', resource: '*.env.*', effect: 'deny' },
        { action: 'read', resource: '*.env.example', effect: 'allow' },
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'write', resource: '*', effect: 'deny' },
        { action: 'patch', resource: '*', effect: 'deny' },
        { action: 'shell', resource: '*', effect: 'deny' },
        { action: 'bash', resource: '*', effect: 'deny' },
        { action: 'webfetch', resource: '*', effect: 'deny' },
        { action: 'websearch', resource: '*', effect: 'deny' },
        { action: 'browser', resource: '*', effect: 'deny' },
        { action: 'question', resource: '*', effect: 'deny' }
      ]
    }
  }

  return {
    $schema: 'https://opencode.ai/config.json',
    permissions: [
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'read', resource: '*.env', effect: 'deny' },
      { action: 'read', resource: '*.env.*', effect: 'deny' },
      { action: 'read', resource: '*.env.example', effect: 'allow' },
      { action: 'question', resource: '*', effect: 'deny' },
      { action: 'browser', resource: '*', effect: 'deny' }
    ]
  }
}

export function buildOpenCodeArgs(req: CliRunRequest): string[] {
  const args = ['run', '--standalone', '--archived', '--format', 'json']
  if (req.model) args.push('--model', req.model)
  if (req.resumeSessionId) args.push('--session', req.resumeSessionId)
  return args
}

export class OpenCodeProvider implements CliAgentProvider {
  readonly id = 'opencode' as const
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
      probeOpenCodeAuth(binary)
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
        ? `OpenCode ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Update and retry.`
        : auth.authStatus === 'missing'
          ? 'Run `opencode auth login` to connect an OpenCode Go or subscription provider.'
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
        message: 'OpenCode is not installed or not on PATH.',
        recoverable: false,
        hint: INSTALL_HINT
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: 'error',
        code: 'provider-version-too-old',
        message: `OpenCode ${detection.version} is older than ${MINIMUM_VERSION}.`,
        recoverable: false,
        hint: detection.installHint
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.authStatus === 'missing') {
      const error: CliRunError = {
        code: 'provider-not-authenticated',
        message: detection.authDetail ?? 'OpenCode has no stored credentials. Run `opencode auth login`.'
      }
      req.onEvent({
        kind: 'error',
        code: error.code,
        message: error.message,
        recoverable: false,
        hint: 'Run `opencode auth login`.'
      })
      return { exitCode: -1, durationMs: Date.now() - started, error }
    }

    const mode = req.mode ?? 'read-only'
    const isJsonMode = req.outputMode === 'json' || !!req.jsonSchema
    const args = buildOpenCodeArgs(req)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-opencode-'))
    try {
      fs.chmodSync(tmpDir, 0o700)
    } catch {
      /* ignore */
    }
    const xdgConfigHome = path.join(tmpDir, 'xdg-config')
    const openCodeConfigDir = path.join(xdgConfigHome, 'opencode')
    fs.mkdirSync(openCodeConfigDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      path.join(openCodeConfigDir, 'opencode.json'),
      JSON.stringify(buildOpenCodeIsolatedConfig(mode), null, 2),
      { encoding: 'utf-8', mode: 0o600 }
    )

    req.onEvent({ kind: 'session-start', provider: 'opencode', model: req.model, cwd: req.cwd })

    const ctx = createOpenCodeJsonContext()
    let rawStdout = ''
    let rawStderr = ''
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        env: { XDG_CONFIG_HOME: xdgConfigHome },
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          rawStdout += `${line}\n`
          const events = parseOpenCodeJsonLine(line, ctx)
          for (const ev of events) req.onEvent(ev)
        },
        onStderrLine: (line) => {
          if (!line.trim()) return
          rawStderr += `${line}\n`
          req.onEvent({ kind: 'message', role: 'system', text: line, markdown: false })
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: 'error',
            code: 'subprocess-crashed',
            message: `Failed to spawn opencode: ${err.message}`,
            recoverable: false
          })
        }
      }
    )

    const composedPrompt = req.systemPrompt
      ? `${req.systemPrompt}\n\n---\n\n${req.prompt}`
      : req.prompt
    try {
      managed.child.stdin.write(composedPrompt)
      managed.child.stdin.end()
    } catch {
      /* surfaced via close */
    }

    try {
      const { code, timedOut } = await managed.exit
      const durationMs = Date.now() - started

      const answerText = ctx.texts.join('')
      let structuredOutput: unknown
      if (isJsonMode && answerText.trim()) {
        const extracted = extractJsonCandidate(answerText)
        structuredOutput = extracted !== undefined ? extracted : answerText
      }

      let error = ctx.error
      if (!error && code !== 0 && rawStderr.trim()) {
        error = classifyOpenCodeError(rawStderr.trim())
      }
      if (timedOut) {
        const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
        error = {
          code: 'cancelled',
          message: `OpenCode session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}`
        }
        structuredOutput = undefined
      }

      const modelMeta = resolveModelMetadata('opencode', req.model, ctx.reportedModel)

      req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut && !error })
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: ctx.tokensIn || undefined,
        tokensOut: ctx.tokensOut || undefined,
        costUsd: ctx.costUsd || undefined,
        ...(answerText && !error ? { text: answerText } : {}),
        ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        ...(rawStdout ? { rawOutput: rawStdout } : {}),
        ...modelMeta,
        ...(error ? { error } : {}),
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(timedOut ? { timedOut } : {})
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelAll()
  }
}
