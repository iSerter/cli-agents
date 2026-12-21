import type {
  CliAgentProvider,
  CliCapabilities,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from '../../common/types'
import { extractJsonCandidate } from '../../common/json-extract'
import { isVersionAtLeast, probeVersion, whichBinary } from '../detection'
import { ProcessManager } from '../processManager'
import {
  createOpenCodeJsonContext,
  parseOpenCodeJsonLine,
  parseOpenCodeLine
} from '../streamParsers/opencode-events'

const MINIMUM_VERSION = '0.1.0'
const BINARY = 'opencode'
const DOCS_URL = 'https://opencode.ai'
const INSTALL_URL = 'https://opencode.ai/docs/getting-started'
const INSTALL_HINT = `Install OpenCode from ${DOCS_URL} and run \`opencode --version\` to verify.`

const CAPABILITIES: CliCapabilities = {
  mcp: true,
  streamJson: false,
  abortSignal: true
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
        ? `OpenCode ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Update and retry.`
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

    const isJsonMode = req.outputMode === 'json' || !!req.jsonSchema
    const args = ['run', '--format', isJsonMode ? 'json' : 'default']
    if (req.model) args.push('--model', req.model)
    // OpenCode has no reasoning-effort flag, so `req.effort` is ignored.
    if (req.resumeSessionId) args.push('--session', req.resumeSessionId)

    req.onEvent({ kind: 'session-start', provider: 'opencode', model: req.model, cwd: req.cwd })

    // `--format json` streams one JSON event per line; the default format is
    // human-readable text. Either way the answer is recovered after the run:
    // from accumulated `text` events in JSON mode, from salvaged message
    // text by the caller in default mode.
    const ctx = createOpenCodeJsonContext()
    let rawStdout = ''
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
          rawStdout += `${line}\n`
          const events = isJsonMode ? parseOpenCodeJsonLine(line, ctx) : parseOpenCodeLine(line)
          for (const ev of events) req.onEvent(ev)
        },
        onStderrLine: (line) => {
          if (!line.trim()) return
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

    const { code, timedOut } = await managed.exit
    const durationMs = Date.now() - started

    // The answer lives in the accumulated `text` events. It should be the
    // schema JSON the prompt asked for; when it is not (chatter around the
    // JSON, a fence, TUI leftovers), the largest parsable span still counts.
    let structuredOutput: unknown
    const answerText = ctx.texts.join('')
    if (isJsonMode && answerText.trim()) {
      const extracted = extractJsonCandidate(answerText)
      structuredOutput = extracted !== undefined ? extracted : answerText
    }

    let error = ctx.error
    if (timedOut) {
      // The CLI reports a killed session as nothing at all; say why.
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
      error = {
        code: 'cancelled',
        message: `OpenCode session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}`
      }
    }

    req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut && !error })
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: ctx.tokensIn || undefined,
      tokensOut: ctx.tokensOut || undefined,
      costUsd: ctx.costUsd || undefined,
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
      ...(rawStdout ? { rawOutput: rawStdout } : {}),
      ...(error ? { error } : {}),
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(timedOut ? { timedOut } : {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelCurrent()
  }
}
