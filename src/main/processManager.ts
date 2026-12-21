import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { EventEmitter } from 'events'
import { buildSanitizedChildEnv } from './envAllowlist'

export interface SpawnOptions {
  binary: string
  args: string[]
  cwd: string
  env?: Record<string, string>
  /** Caller signal that should terminate the subprocess. */
  signal?: AbortSignal
  /**
   * Absolute timeout in ms. After this we kill regardless of caller signal.
   * Defaults to 10 minutes.
   */
  timeoutMs?: number
  /**
   * Termination ladder. Default: SIGINT → 2000ms → SIGTERM → 2000ms → SIGKILL.
   * Each step's `delayMs` is the time we wait for the process to exit before
   * sending the next signal.
   */
  terminationLadder?: TerminationStep[]
}

export interface TerminationStep {
  signal: NodeJS.Signals
  delayMs: number
}

export const DEFAULT_TERMINATION_LADDER: TerminationStep[] = [
  { signal: 'SIGINT', delayMs: 2000 },
  { signal: 'SIGTERM', delayMs: 2000 },
  { signal: 'SIGKILL', delayMs: 0 }
]

export type StreamSink = (chunk: string) => void

export interface ProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
  /** True when the wall-clock guard (`timeoutMs`) started the termination ladder. */
  timedOut: boolean
}

export interface ManagedProcess {
  /** Resolves with the child's exit code (or null if signal-killed). */
  exit: Promise<ProcessExit>
  /** Best-effort: explicitly trigger the termination ladder. */
  cancel(): Promise<void>
  /** Underlying handle, for advanced use cases (e.g. stdin writes). */
  child: ChildProcessWithoutNullStreams
}

export interface SpawnHandlers {
  onStdoutLine?: StreamSink
  onStderrLine?: StreamSink
  onSpawnError?: (err: Error) => void
}

/**
 * Manages concurrent CLI subprocesses: sanitized environment allowlist (L2),
 * POSIX process-group isolation + `-pgid` termination ladder (L6), line-buffered
 * stream parsing, and independent per-run cancellation handles.
 */
export class ProcessManager extends EventEmitter {
  private readonly active = new Set<ManagedProcess>()

  spawn(opts: SpawnOptions, handlers: SpawnHandlers = {}): ManagedProcess {
    const env = buildSanitizedChildEnv(opts.cwd, process.env, opts.env)
    const useProcessGroup = process.platform !== 'win32'

    const child = spawn(opts.binary, opts.args, {
      cwd: opts.cwd,
      env,
      detached: useProcessGroup,
      stdio: ['pipe', 'pipe', 'pipe']
    }) as ChildProcessWithoutNullStreams

    const lineSink = (sink: StreamSink | undefined): ((chunk: Buffer) => void) => {
      let buf = ''
      return (chunk) => {
        buf += chunk.toString('utf-8')
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '')
          buf = buf.slice(nl + 1)
          if (line.length === 0) continue
          try {
            sink?.(line)
          } catch (err) {
            this.emit('handler-error', err)
          }
        }
      }
    }

    child.stdout.on('data', lineSink(handlers.onStdoutLine))
    child.stderr.on('data', lineSink(handlers.onStderrLine))
    if (handlers.onSpawnError) child.on('error', handlers.onSpawnError)

    const ladder = opts.terminationLadder ?? DEFAULT_TERMINATION_LADDER
    let timedOut = false
    const exitPromise: Promise<ProcessExit> = new Promise((resolve) => {
      child.on('close', (code, signal) => {
        resolve({ code, signal, timedOut })
      })
    })

    let cancelling: Promise<void> | null = null
    const cancel = async (): Promise<void> => {
      if (cancelling) return cancelling
      cancelling = (async (): Promise<void> => {
        for (const step of ladder) {
          if (child.exitCode !== null || child.signalCode !== null) return
          // Signal the entire POSIX process group (-pgid) so grandchild shells,
          // language servers, and MCP processes exit together.
          if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
            try {
              process.kill(-child.pid, step.signal)
            } catch {
              /* group may already be gone */
            }
          }
          try {
            child.kill(step.signal)
          } catch {
            /* may already be dead */
          }
          if (step.delayMs > 0) {
            await waitForExitOrTimeout(child, step.delayMs)
          }
        }
      })()
      return cancelling
    }

    // Propagate caller-provided AbortSignal.
    const sig = opts.signal
    if (sig) {
      if (sig.aborted) void cancel()
      else sig.addEventListener('abort', () => void cancel(), { once: true })
    }

    // Wall-clock guard.
    const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000
    const timer = setTimeout(() => {
      timedOut = true
      void cancel()
    }, timeoutMs)
    void exitPromise.then(() => clearTimeout(timer))

    const managed: ManagedProcess = { exit: exitPromise, cancel, child }
    this.active.add(managed)
    void exitPromise.then(() => {
      this.active.delete(managed)
    })
    return managed
  }

  /**
   * Cancel every active subprocess managed by this instance.
   */
  async cancelCurrent(): Promise<void> {
    await this.cancelAll()
  }

  async cancelAll(): Promise<void> {
    await Promise.all([...this.active].map((m) => m.cancel()))
  }

  hasActive(): boolean {
    return this.active.size > 0
  }

  activeCount(): number {
    return this.active.size
  }
}

function waitForExitOrTimeout(
  child: ChildProcessWithoutNullStreams,
  ms: number
): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const t = setTimeout(resolve, ms)
    child.once('close', () => {
      clearTimeout(t)
      resolve()
    })
  })
}
