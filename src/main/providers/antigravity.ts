import { randomUUID } from 'crypto'
import { unlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type {
  CliAgentProvider,
  CliCapabilities,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from '../../common/types'
import { isVersionAtLeast, probeVersion, whichBinary } from '../detection'
import { ProcessManager } from '../processManager'
import {
  createAntigravityParseContext,
  parseAntigravityStreamJsonLine
} from '../streamParsers/antigravity-events'

const MINIMUM_VERSION = '1.0.0'
const BINARY = 'agy'
const DOCS_URL = 'https://antigravity.google/docs'
const INSTALL_URL = 'https://antigravity.google/docs/cli/reference'
const INSTALL_HINT = `Install Antigravity CLI from ${DOCS_URL} and run \`agy\` to authenticate.`

const CAPABILITIES: CliCapabilities = {
  mcp: true,
  streamJson: true,
  abortSignal: true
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
        ? `Antigravity CLI ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Update and retry.`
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

    const composedPrompt = req.systemPrompt
      ? `${req.systemPrompt}\n\n---\n\n${req.prompt}`
      : req.prompt

    const promptFile = join(tmpdir(), `agy-prompt-${Date.now()}-${randomUUID()}.txt`)
    await writeFile(promptFile, composedPrompt, 'utf-8')

    const isJsonMode = req.outputMode === 'json' || !!req.jsonSchema
    const args: string[] = [
      '--output-format',
      isJsonMode ? 'json' : 'stream-json',
      '--dangerously-skip-permissions'
    ]
    if (req.jsonSchema) {
      args.push('--json-schema', JSON.stringify(req.jsonSchema))
    }
    if (req.model) args.push('--model', req.model)
    // Antigravity has no reasoning-effort flag, so `req.effort` is ignored.

    // Pass prompt with -p at the end
    args.push('-p', `Please read and follow the instructions in ${promptFile}`)

    req.onEvent({
      kind: 'session-start',
      provider: 'antigravity',
      model: req.model,
      cwd: req.cwd
    })

    let tokensIn = 0
    let tokensOut = 0
    let structuredOutput: any
    let rawStdout = ''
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
          const parsed = parseAntigravityStreamJsonLine(line, parseCtx)
          if (parsed.unparseable) {
            if (line.trim()) {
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
            message: `Failed to spawn agy: ${err.message}`,
            recoverable: false
          })
        }
      }
    )

    // Stdin is not needed for print mode, close it immediately to prevent hanging.
    managed.child.stdin.end()

    try {
      const { code } = await managed.exit
      const durationMs = Date.now() - started

      if (isJsonMode && rawStdout.trim()) {
        try {
          const json = JSON.parse(rawStdout.trim())
          if (json.structured_output !== undefined) {
            structuredOutput = json.structured_output
          } else if (json.response) {
            // Extract from markdown json fenced block or raw json string
            const match = json.response.match(/```(?:json)?\s*([\s\S]*?)\s*```/)
            const candidateStr = match ? match[1].trim() : json.response.trim()
            try {
              structuredOutput = JSON.parse(candidateStr)
            } catch {
              structuredOutput = candidateStr
            }
          }
          if (json.usage) {
            tokensIn = json.usage.input_tokens ?? 0
            tokensOut = json.usage.output_tokens ?? 0
          }
        } catch {
          // Output was not single JSON
        }
      }

      req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 })
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: tokensIn || undefined,
        tokensOut: tokensOut || undefined,
        structuredOutput,
        rawOutput: rawStdout
      }
    } finally {
      await unlink(promptFile).catch(() => {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelCurrent()
  }
}
