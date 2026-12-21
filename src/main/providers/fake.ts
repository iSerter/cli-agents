import fs from 'node:fs'
import path from 'node:path'
import type {
  CliAgentProvider,
  CliCapabilities,
  CliProviderId,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from '../../common/types'

const CAPABILITIES: CliCapabilities = { mcp: false, streamJson: false, abortSignal: true }

/**
 * One scripted answer. `match` picks the step by the request's model, so one
 * fake can stand in for several entries of a fallback chain; a step without
 * `match` answers whatever call reaches it.
 */
export interface FakeStep {
  /**
   * Which calls the step answers: a model, and/or text the rendered prompt
   * must contain (several calls to one model in one stage, e.g. one per
   * item, each get their own step whatever order they run in).
   */
  match?: { model?: string; promptIncludes?: string }
  /** Output the "agent" returns (an object for JSON mode, or a string). */
  output?: unknown
  /**
   * Files the "agent" writes into the request's cwd before answering, as
   * `relative path → content`. The fake provider is agentic stages' test
   * double; absolute paths and `..` are rejected so tests stay in the sandbox.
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
}

export interface FakeScript {
  steps: FakeStep[]
}

export interface FakeCall {
  model?: string
  effort?: string
  prompt: string
  resumeSessionId?: string
}

/**
 * A provider that never spawns anything: it replays scripted steps, either
 * inline or from a fixture JSON file (`{ "steps": [...] }`). Each call takes
 * the first unused step whose `match` fits the request. A call with nothing
 * left to replay fails like a crashed CLI.
 */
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
    return { installed: true, version: '0.0.0', binaryPath: 'fake', authStatus: 'ok' }
  }

  async run(req: CliRunRequest): Promise<CliRunResult> {
    this.calls.push({
      model: req.model,
      effort: req.effort,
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

    if (step.writeFiles) {
      for (const [rel, content] of Object.entries(step.writeFiles)) {
        if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          throw new Error(`fake provider: writeFiles path '${rel}' must be relative and inside the working directory`)
        }
        const file = path.join(req.cwd, rel)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content, 'utf-8')
      }
    }

    if (step.error) {
      req.onEvent({ kind: 'error', code: step.error.code, message: step.error.message, recoverable: false })
    }
    req.onEvent({ kind: 'session-end', durationMs, ok: !step.error })
    return {
      exitCode: step.exitCode ?? (step.error ? 1 : 0),
      durationMs,
      ...(step.tokensIn !== undefined ? { tokensIn: step.tokensIn } : {}),
      ...(step.tokensOut !== undefined ? { tokensOut: step.tokensOut } : {}),
      ...(step.output !== undefined ? { structuredOutput: step.output, rawOutput: JSON.stringify(step.output) } : {}),
      ...(step.error ? { error: step.error } : {}),
      ...(step.sessionId ? { sessionId: step.sessionId } : {})
    }
  }

  async cancel(): Promise<void> {}
}
