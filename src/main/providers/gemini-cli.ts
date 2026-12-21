import type {
  CliAgentProvider,
  CliCapabilities,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from '../../common/types'
import { isVersionAtLeast, probeVersion, whichBinary } from '../detection'
import { ProcessManager } from '../processManager'
import { extractJsonCandidate } from '../../common/json-extract'
import { classifyGeminiError, parseGeminiJsonOutput, parseGeminiLine } from '../streamParsers/gemini-events'

const MINIMUM_VERSION = '0.1.0'
const BINARY = 'gemini'
const DOCS_URL = 'https://github.com/google-gemini/gemini-cli'
const INSTALL_URL = 'https://github.com/google-gemini/gemini-cli?tab=readme-ov-file#installation'
const INSTALL_HINT = `Install the Gemini CLI from ${DOCS_URL} and authenticate.`

const CAPABILITIES: CliCapabilities = {
  mcp: true,
  streamJson: false,
  abortSignal: true
}

export class GeminiCliProvider implements CliAgentProvider {
  readonly id = 'gemini-cli' as const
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
        ? `Gemini CLI ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Update and retry.`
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
        message: 'Gemini CLI is not installed or not on PATH.',
        recoverable: false,
        hint: INSTALL_HINT
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: 'error',
        code: 'provider-version-too-old',
        message: `Gemini CLI ${detection.version} is older than ${MINIMUM_VERSION}.`,
        recoverable: false,
        hint: detection.installHint
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }

    // `--yolo` enables non-interactive mode. In JSON mode the prompt goes
    // through `-p` (piped stdin alone does not reliably trigger headless
    // JSON output) and stdout is a single `{response, stats, error}` object.
    const isJsonMode = req.outputMode === 'json' || !!req.jsonSchema
    const args = ['--yolo']
    const composedPrompt = req.systemPrompt ? `${req.systemPrompt}\n\n---\n\n${req.prompt}` : req.prompt
    if (isJsonMode) {
      args.push('--output-format', 'json')
      args.push('-p', composedPrompt)
    }
    if (req.model) args.push('--model', req.model)
    // Gemini CLI has no reasoning-effort flag, so `req.effort` is ignored.

    req.onEvent({ kind: 'session-start', provider: 'gemini-cli', model: req.model, cwd: req.cwd })

    let rawStdout = ''
    const stderrLines: string[] = []
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        // Project folders are user-owned and explicitly opted into for execution;
        // trust the workspace so headless runs don't hit the interactive prompt.
        // See https://geminicli.com/docs/cli/trusted-folders/#headless-and-automated-environments
        env: { GEMINI_CLI_TRUST_WORKSPACE: 'true' },
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          rawStdout += `${line}\n`
          // JSON mode is parsed wholesale after the run; per-line events
          // would only splice protocol noise into the transcript.
          if (isJsonMode) return
          for (const ev of parseGeminiLine(line)) req.onEvent(ev)
        },
        onStderrLine: (line) => {
          if (!line.trim()) return
          stderrLines.push(line)
          req.onEvent({ kind: 'message', role: 'system', text: line, markdown: false })
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: 'error',
            code: 'subprocess-crashed',
            message: `Failed to spawn gemini: ${err.message}`,
            recoverable: false
          })
        }
      }
    )

    if (isJsonMode) {
      // The prompt already went through `-p`; close stdin so nothing is read twice.
      try {
        managed.child.stdin.end()
      } catch {
        /* surfaced via close */
      }
    } else {
      try {
        managed.child.stdin.write(composedPrompt)
        managed.child.stdin.end()
      } catch {
        /* surfaced via close */
      }
    }

    const { code, timedOut } = await managed.exit
    const durationMs = Date.now() - started

    let structuredOutput: unknown
    let tokensIn: number | undefined
    let tokensOut: number | undefined
    let sessionId: string | undefined
    let error: ReturnType<typeof classifyGeminiError> | undefined
    if (isJsonMode && rawStdout.trim()) {
      const parsed = parseGeminiJsonOutput(rawStdout)
      tokensIn = parsed.tokensIn
      tokensOut = parsed.tokensOut
      sessionId = parsed.sessionId
      error = parsed.error
      if (parsed.response) {
        // Keep the answer visible in the transcript; the structured copy
        // below is what schema validation reads.
        req.onEvent({ kind: 'message', role: 'assistant', text: parsed.response, markdown: true })
        const extracted = extractJsonCandidate(parsed.response)
        structuredOutput = extracted !== undefined ? extracted : parsed.response
      }
    }
    // A CLI that cannot sign in dies with its reason on stderr and nothing on stdout.
    if (!error && code !== 0 && !timedOut) {
      const stderr = stderrLines.join('\n')
      const classified = classifyGeminiError(stderr)
      if (classified.code !== 'unknown') {
        error = { ...classified, message: stderrLines.find((l) => /Error|not supported|log ?in/i.test(l)) ?? stderrLines[0] ?? classified.message }
      }
    }
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
      error = {
        code: 'cancelled',
        message: `Gemini CLI session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}`
      }
    }

    req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut && !error })
    return {
      exitCode: code ?? -1,
      durationMs,
      ...(tokensIn ? { tokensIn } : {}),
      ...(tokensOut ? { tokensOut } : {}),
      ...(structuredOutput !== undefined ? { structuredOutput } : {}),
      ...(rawStdout ? { rawOutput: rawStdout } : {}),
      ...(error ? { error } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(timedOut ? { timedOut } : {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelCurrent()
  }
}
