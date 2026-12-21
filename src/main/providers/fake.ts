import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  CliAgentProvider,
  CliCapabilities,
  CliExecutionMode,
  CliProviderId,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult,
  ManagedCliRun
} from '../../common/types'
import { resolveModelMetadata } from '../modelFamily'
import { runWithSchemaValidationAndRepair } from '../schemaValidator'

const CAPABILITIES: CliCapabilities = { mcp: false, streamJson: true, abortSignal: true }

export interface FakeToolCall {
  id?: string
  tool: string
  input: unknown
}

export interface FakeStep {
  match?: { model?: string; promptIncludes?: string }
  /** Output the "agent" returns (an object for JSON mode, or a string). */
  output?: unknown
  /** Optional explicit text override (defaults to string output or stringified JSON). */
  text?: string
  /** Optional simulated reported model ID (to test L7 family verification). */
  reportedModel?: string
  /** Optional simulated tool-call events (to test blindness read audits). */
  toolCalls?: FakeToolCall[]
  /**
   * Files the "agent" writes into the request's cwd before answering, as
   * `relative path → content`. Blocked when `req.mode` is `'read-only'`.
   */
  writeFiles?: Record<string, string>
  /** A provider failure instead of an answer. */
  error?: CliRunError
  exitCode?: number
  tokensIn?: number
  tokensOut?: number
  sessionId?: string
  /** Answer every matching call instead of only the first one. */
  repeat?: boolean
  /** Reported duration; defaults to 1 ms. */
  durationMs?: number
  /** Real async delay before resolving (useful for concurrency/lock tests). */
  delayMs?: number
}

export interface FakeScript {
  steps: FakeStep[]
}

export interface FakeCall {
  cwd: string
  model?: string
  effort?: string
  mode: CliExecutionMode
  prompt: string
  resumeSessionId?: string
}

export class FakeProvider implements CliAgentProvider {
  readonly id: CliProviderId = 'fake'
  readonly capabilities = CAPABILITIES
  readonly minimumVersion = '0.0.0'
  readonly calls: FakeCall[] = []
  private readonly steps: FakeStep[]
  private readonly used = new Set<number>()

  constructor(script: FakeScript | FakeStep[] | string = []) {
    if (typeof script === 'string') {
      this.steps = (JSON.parse(fs.readFileSync(script, 'utf-8')) as FakeScript).steps
    } else {
      this.steps = Array.isArray(script) ? script : script.steps
    }
  }

  async detect(): Promise<DetectionResult> {
    return {
      installed: true,
      version: '0.0.0',
      binaryPath: 'fake',
      authStatus: 'ok',
      authMethod: 'subscription',
      authDetail: 'Fake provider (in-memory test double)'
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
    const mode: CliExecutionMode = req.mode ?? 'read-only'
    this.calls.push({
      cwd: req.cwd,
      model: req.model,
      effort: req.effort,
      mode,
      prompt: req.prompt,
      ...(req.resumeSessionId ? { resumeSessionId: req.resumeSessionId } : {})
    })
    req.onEvent({ kind: 'session-start', provider: 'fake', model: req.model, cwd: req.cwd })

    const index = this.steps.findIndex(
      (s, i) =>
        !this.used.has(i) &&
        (s.match?.model === undefined || s.match.model === req.model) &&
        (s.match?.promptIncludes === undefined || req.prompt.includes(s.match.promptIncludes))
    )
    if (index < 0) {
      const error: CliRunError = {
        code: 'subprocess-crashed',
        message: `fake provider has no scripted step left for model ${req.model ?? '(default)'}`
      }
      req.onEvent({ kind: 'error', code: error.code, message: error.message, recoverable: false })
      req.onEvent({ kind: 'session-end', durationMs: 0, ok: false })
      return { exitCode: 1, durationMs: 0, error }
    }
    const step = this.steps[index]!
    if (!step.repeat) this.used.add(index)
    const durationMs = step.durationMs ?? 1

    if (step.delayMs && step.delayMs > 0) {
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) {
          resolve()
          return
        }
        const t = setTimeout(resolve, step.delayMs)
        req.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t)
            resolve()
          },
          { once: true }
        )
      })
      if (req.signal.aborted) {
        const error: CliRunError = { code: 'cancelled', message: 'Fake provider run cancelled' }
        req.onEvent({ kind: 'session-end', durationMs, ok: false })
        return { exitCode: 130, durationMs, error }
      }
    }

    if (step.toolCalls) {
      for (const tc of step.toolCalls) {
        req.onEvent({
          kind: 'tool-call',
          id: tc.id ?? `fake-tc-${randomUUID()}`,
          tool: tc.tool,
          input: tc.input
        })
      }
    }

    if (step.writeFiles) {
      for (const [rel] of Object.entries(step.writeFiles)) {
        if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          throw new Error(
            `fake provider: writeFiles path '${rel}' must be relative and inside the working directory`
          )
        }
      }
      if (mode === 'read-only') {
        const error: CliRunError = {
          code: 'file-write-blocked',
          message: 'FakeProvider blocked writeFiles because mode is read-only'
        }
        req.onEvent({ kind: 'error', code: error.code, message: error.message, recoverable: false })
        req.onEvent({ kind: 'session-end', durationMs, ok: false })
        return { exitCode: 1, durationMs, error }
      }
      for (const [rel, content] of Object.entries(step.writeFiles)) {
        const file = path.join(req.cwd, rel)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content, 'utf-8')
      }
    }

    const resolvedText =
      step.text ??
      (typeof step.output === 'string'
        ? step.output
        : step.output !== undefined
          ? JSON.stringify(step.output)
          : undefined)

    if (resolvedText && !step.error) {
      req.onEvent({
        kind: 'message',
        role: 'assistant',
        text: resolvedText,
        markdown: true,
        final: true
      })
    }

    if (step.error) {
      req.onEvent({
        kind: 'error',
        code: step.error.code,
        message: step.error.message,
        recoverable: false
      })
    }

    const modelMeta = resolveModelMetadata('fake', req.model, step.reportedModel)

    req.onEvent({ kind: 'session-end', durationMs, ok: !step.error })
    return {
      exitCode: step.exitCode ?? (step.error ? 1 : 0),
      durationMs,
      ...(step.tokensIn !== undefined ? { tokensIn: step.tokensIn } : {}),
      ...(step.tokensOut !== undefined ? { tokensOut: step.tokensOut } : {}),
      ...(resolvedText !== undefined && !step.error ? { text: resolvedText } : {}),
      ...(step.output !== undefined
        ? {
            structuredOutput: step.output,
            rawOutput: typeof step.output === 'string' ? step.output : JSON.stringify(step.output)
          }
        : {}),
      ...modelMeta,
      ...(step.error ? { error: step.error } : {}),
      ...(step.sessionId ? { sessionId: step.sessionId } : {})
    }
  }

  async cancel(): Promise<void> {}
}
