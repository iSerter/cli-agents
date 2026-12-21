import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  CliAgentProvider,
  CliCapabilities,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from '../../common/types'
import { isVersionAtLeast, probeVersion, whichBinary } from '../detection'
import { ProcessManager } from '../processManager'
import { createCodexParseContext, parseCodexLine } from '../streamParsers/codex-events'

const MINIMUM_VERSION = '0.40.0'
const BINARY = 'codex'
const DOCS_URL = 'https://developers.openai.com/codex/cli'
const INSTALL_URL = 'https://developers.openai.com/codex/cli'
const INSTALL_HINT = 'Install Codex CLI: `npm install -g @openai/codex`, then run `codex login`.'

const CAPABILITIES: CliCapabilities = {
  mcp: false,
  streamJson: true,
  abortSignal: true
}

/**
 * `--output-schema` goes through OpenAI structured outputs, which rejects an
 * object schema that leaves `additionalProperties` open. Close every object
 * that does not say otherwise.
 */
export function prepareCodexJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(prepareCodexJsonSchema)
  if (!schema || typeof schema !== 'object') return schema
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema)) out[k] = prepareCodexJsonSchema(v)
  if (out.type === 'object' && out.additionalProperties === undefined) out.additionalProperties = false
  return out
}

/** Maps a `CliRunRequest` onto `codex exec` arguments. The prompt goes on stdin (`-`). */
export function buildCodexArgs(req: CliRunRequest, files: { schemaFile?: string; lastMessageFile: string }): string[] {
  const args = ['exec', '--json', '--skip-git-repo-check', '--color', 'never', '-C', req.cwd]
  if (req.dangerousSkipPermissions) args.push('--dangerously-bypass-approvals-and-sandbox')
  else args.push('--sandbox', 'workspace-write')
  if (req.model) args.push('--model', req.model)
  if (req.effort) args.push('-c', `model_reasoning_effort="${req.effort}"`)
  if (files.schemaFile) args.push('--output-schema', files.schemaFile)
  args.push('--output-last-message', files.lastMessageFile)
  // Codex has no system-prompt flag or tool allow-list; the system prompt is
  // prepended to the prompt and `allowedTools` is ignored.
  args.push('-')
  return args
}

export class CodexProvider implements CliAgentProvider {
  readonly id = 'codex' as const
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
        ? `Codex ${probe.version ?? 'unknown'} is older than ${MINIMUM_VERSION}. Run \`npm install -g @openai/codex\` to upgrade.`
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
        message: 'Codex CLI is not installed or not on PATH.',
        recoverable: false,
        hint: INSTALL_HINT
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: 'error',
        code: 'provider-version-too-old',
        message: `Codex ${detection.version} is older than ${MINIMUM_VERSION}. Upgrade and retry.`,
        recoverable: false,
        hint: detection.installHint
      })
      return { exitCode: -1, durationMs: Date.now() - started }
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-codex-'))
    const lastMessageFile = path.join(tmp, 'last-message.txt')
    let schemaFile: string | undefined
    if (req.jsonSchema) {
      schemaFile = path.join(tmp, 'schema.json')
      fs.writeFileSync(schemaFile, JSON.stringify(prepareCodexJsonSchema(req.jsonSchema)), 'utf-8')
    }
    const args = buildCodexArgs(req, { schemaFile, lastMessageFile })

    req.onEvent({ kind: 'session-start', provider: 'codex', model: req.model, cwd: req.cwd })

    const ctx = createCodexParseContext()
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
          rawStdout += line + '\n'
          for (const ev of parseCodexLine(line, ctx).events) req.onEvent(ev)
        },
        onStderrLine: (line) => {
          if (!line.trim()) return
          req.onEvent({ kind: 'message', role: 'system', text: line, markdown: false })
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: 'error',
            code: 'subprocess-crashed',
            message: `Failed to spawn codex: ${err.message}`,
            recoverable: false
          })
        }
      }
    )

    try {
      managed.child.stdin.write(req.systemPrompt ? `${req.systemPrompt}\n\n---\n\n${req.prompt}` : req.prompt)
      managed.child.stdin.end()
    } catch {
      // Will surface via the exit below.
    }

    const { code, timedOut } = await managed.exit
    const durationMs = Date.now() - started

    let lastMessage = ctx.lastMessage
    if (fs.existsSync(lastMessageFile)) {
      const fromFile = fs.readFileSync(lastMessageFile, 'utf-8').trim()
      if (fromFile) lastMessage = fromFile
    }
    fs.rmSync(tmp, { recursive: true, force: true })

    let structuredOutput: unknown
    if (lastMessage !== undefined && req.jsonSchema) {
      try {
        structuredOutput = JSON.parse(lastMessage)
      } catch {
        structuredOutput = lastMessage
      }
    } else {
      structuredOutput = lastMessage
    }

    let error = ctx.error
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1000) / 1000)
      error = { code: 'cancelled', message: `Codex session timed out after ${limitSec}s${error ? ` (${error.message})` : ''}` }
    }

    req.onEvent({ kind: 'session-end', durationMs, ok: code === 0 && !timedOut && !error })
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: ctx.tokensIn || undefined,
      tokensOut: ctx.tokensOut || undefined,
      structuredOutput,
      rawOutput: rawStdout,
      ...(error ? { error } : {}),
      ...(ctx.threadId ? { sessionId: ctx.threadId } : {}),
      ...(timedOut ? { timedOut } : {})
    }
  }

  async cancel(): Promise<void> {
    await this.procs.cancelCurrent()
  }
}
