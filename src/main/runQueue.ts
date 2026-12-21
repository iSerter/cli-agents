import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CliProviderId, CliRunRequest, CliRunResult } from '../common/types'
import type { CliAgentRegistry } from './registry'

export interface LockOwnerRecord {
  pid: number
  processStartTime: string
  runId: string
  provider: CliProviderId
  acquiredAt: string
}

export interface CooldownRecord {
  provider: CliProviderId
  untilMs: number
  reason: string
  recordedAt: string
}

export type ProviderConcurrencyLimits = Partial<Record<CliProviderId, number>>

export const DEFAULT_PROVIDER_CONCURRENCY: Record<CliProviderId, number> = {
  'claude-code': 2,
  antigravity: 2,
  codex: 1,
  opencode: 1,
  fake: 16
}

/**
 * Queries the OS start timestamp for `pid` (e.g. `Mon Dec 21 09:00:00 2026` on
 * macOS/Linux) so lock recovery detects PID reuse after a crash or reboot.
 * Returns `null` if the process does not exist.
 */
export function getProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
  } catch (err: any) {
    if (err?.code === 'ESRCH') return null
  }
  if (process.platform === 'win32') {
    return `pid:${pid}`
  }
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000
    }).trim()
    return out || null
  } catch {
    return null
  }
}

/**
 * Verifies whether `{ pid, processStartTime }` is still the exact live OS process.
 */
export function isProcessOwnerAlive(pid: number, expectedStartTime?: string): boolean {
  const actual = getProcessStartTime(pid)
  if (!actual) return false
  if (!expectedStartTime) return true
  return actual === expectedStartTime
}

export interface ProviderLockManagerOptions {
  /** Directory holding cross-process lockfiles. Defaults to `~/.smartflows/locks`. */
  lockDir?: string
  /** Per-provider concurrency limits. */
  concurrency?: ProviderConcurrencyLimits
  /** Polling interval while waiting for a busy slot (ms). Default 150ms. */
  pollIntervalMs?: number
  /** Default cooldown duration on `quota-exceeded` (ms). Default 60_000ms. */
  quotaCooldownMs?: number
}

export interface AcquiredProviderLease {
  provider: CliProviderId
  slot: number
  lockPath: string
  runId: string
  release(): void
}

/**
 * Cross-process provider concurrency & `$CODEX_HOME` lockfile manager (L8).
 *
 * Uses numbered atomic lockfiles `<lockDir>/<provider>.slot-<N>.lock` (`0700` dir,
 * `wx` exclusive file creation) so concurrent `smartflows` CLI, `SKILL.md`, and
 * `smartflows serve` processes never exceed provider limits or corrupt
 * `$CODEX_HOME/auth.json`.
 */
export class ProviderLockManager {
  readonly lockDir: string
  private readonly limits: Record<CliProviderId, number>
  private readonly pollIntervalMs: number
  private readonly quotaCooldownMs: number

  constructor(opts: ProviderLockManagerOptions = {}) {
    this.lockDir = opts.lockDir ?? path.join(os.homedir(), '.smartflows', 'locks')
    this.limits = { ...DEFAULT_PROVIDER_CONCURRENCY, ...(opts.concurrency ?? {}) }
    this.pollIntervalMs = opts.pollIntervalMs ?? 150
    this.quotaCooldownMs = opts.quotaCooldownMs ?? 60_000
  }

  private ensureDir(): void {
    fs.mkdirSync(this.lockDir, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(this.lockDir, 0o700)
    } catch {
      /* ignore on filesystems without POSIX modes */
    }
  }

  getLimit(provider: CliProviderId): number {
    return Math.max(1, this.limits[provider] ?? 1)
  }

  private slotPath(provider: CliProviderId, slot: number): string {
    return path.join(this.lockDir, `${provider}.slot-${slot}.lock`)
  }

  private cooldownPath(provider: CliProviderId): string {
    return path.join(this.lockDir, `${provider}.cooldown.json`)
  }

  getCooldownRemainingMs(provider: CliProviderId): number {
    const file = this.cooldownPath(provider)
    if (!fs.existsSync(file)) return 0
    try {
      const rec = JSON.parse(fs.readFileSync(file, 'utf-8')) as CooldownRecord
      const remaining = rec.untilMs - Date.now()
      if (remaining <= 0) {
        fs.unlinkSync(file)
        return 0
      }
      return remaining
    } catch {
      return 0
    }
  }

  recordQuotaCooldown(provider: CliProviderId, reason: string, durationMs?: number): void {
    this.ensureDir()
    const rec: CooldownRecord = {
      provider,
      untilMs: Date.now() + (durationMs ?? this.quotaCooldownMs),
      reason,
      recordedAt: new Date().toISOString()
    }
    const tmp = `${this.cooldownPath(provider)}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.cooldownPath(provider))
  }

  clearQuotaCooldown(provider: CliProviderId): void {
    try {
      fs.unlinkSync(this.cooldownPath(provider))
    } catch {
      /* ignore */
    }
  }

  /**
   * Reaps any stale slot lockfiles owned by dead or recycled PIDs.
   */
  reapStaleLocks(provider?: CliProviderId): number {
    if (!fs.existsSync(this.lockDir)) return 0
    const providers = provider
      ? [provider]
      : (Object.keys(this.limits) as CliProviderId[])
    let reaped = 0
    for (const p of providers) {
      const limit = this.getLimit(p)
      for (let slot = 0; slot < Math.max(limit, 8); slot++) {
        const lockFile = this.slotPath(p, slot)
        if (!fs.existsSync(lockFile)) continue
        if (this.tryReapLockFile(lockFile)) reaped += 1
      }
    }
    return reaped
  }

  private tryReapLockFile(lockFile: string): boolean {
    try {
      const raw = fs.readFileSync(lockFile, 'utf-8')
      const owner = JSON.parse(raw) as LockOwnerRecord
      if (!isProcessOwnerAlive(owner.pid, owner.processStartTime)) {
        fs.unlinkSync(lockFile)
        return true
      }
      return false
    } catch {
      // Malformed or vanished lockfile — remove only if older than 2 seconds to avoid race during write.
      try {
        const st = fs.statSync(lockFile)
        if (Date.now() - st.mtimeMs > 2000) {
          fs.unlinkSync(lockFile)
          return true
        }
      } catch {
        /* already gone */
      }
      return false
    }
  }

  tryAcquire(provider: CliProviderId, runId: string = randomUUID()): AcquiredProviderLease | null {
    this.ensureDir()
    const limit = this.getLimit(provider)
    const myStart = getProcessStartTime(process.pid) ?? ''

    for (let slot = 0; slot < limit; slot++) {
      const lockPath = this.slotPath(provider, slot)
      const record: LockOwnerRecord = {
        pid: process.pid,
        processStartTime: myStart,
        runId,
        provider,
        acquiredAt: new Date().toISOString()
      }
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600)
        try {
          fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf-8')
        } finally {
          fs.closeSync(fd)
        }
        let released = false
        return {
          provider,
          slot,
          lockPath,
          runId,
          release: () => {
            if (released) return
            released = true
            try {
              const current = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as LockOwnerRecord
              if (current.runId === runId) {
                fs.unlinkSync(lockPath)
              }
            } catch {
              try {
                fs.unlinkSync(lockPath)
              } catch {
                /* ignore */
              }
            }
          }
        }
      } catch (err: any) {
        if (err?.code === 'EEXIST') {
          if (this.tryReapLockFile(lockPath)) {
            slot -= 1 // Retry the freshly reaped slot immediately
          }
          continue
        }
        throw err
      }
    }
    return null
  }

  async acquire(
    provider: CliProviderId,
    opts?: { signal?: AbortSignal; runId?: string; waitForCooldown?: boolean }
  ): Promise<AcquiredProviderLease> {
    const runId = opts?.runId ?? randomUUID()
    while (true) {
      if (opts?.signal?.aborted) {
        throw new Error(`Aborted while waiting for ${provider} provider lock`)
      }

      if (opts?.waitForCooldown) {
        const cooldownMs = this.getCooldownRemainingMs(provider)
        if (cooldownMs > 0) {
          await sleepWithAbort(Math.min(cooldownMs, this.pollIntervalMs * 2), opts?.signal)
          continue
        }
      }

      const lease = this.tryAcquire(provider, runId)
      if (lease) return lease

      await sleepWithAbort(this.pollIntervalMs, opts?.signal)
    }
  }
}

export interface RunQueueOptions extends ProviderLockManagerOptions {
  registry: CliAgentRegistry
}

/**
 * Coordinates CLI executions across per-provider concurrency lockfiles and
 * records `quota-exceeded` backoff windows automatically.
 */
export class RunQueue {
  readonly locks: ProviderLockManager
  private readonly registry: CliAgentRegistry

  constructor(opts: RunQueueOptions) {
    this.registry = opts.registry
    this.locks = new ProviderLockManager(opts)
  }

  async enqueue(
    providerId: CliProviderId,
    req: CliRunRequest,
    opts?: { runId?: string; honorCooldown?: boolean }
  ): Promise<CliRunResult> {
    if (opts?.honorCooldown !== false) {
      const remaining = this.locks.getCooldownRemainingMs(providerId)
      if (remaining > 0) {
        const secs = Math.ceil(remaining / 1000)
        return {
          exitCode: -1,
          durationMs: 0,
          error: {
            code: 'quota-exceeded',
            message: `Provider '${providerId}' is in quota cooldown for another ${secs}s.`
          }
        }
      }
    }

    let lease: AcquiredProviderLease
    try {
      lease = await this.locks.acquire(providerId, {
        signal: req.signal,
        runId: opts?.runId
      })
    } catch (err: any) {
      return {
        exitCode: -1,
        durationMs: 0,
        error: {
          code: 'cancelled',
          message: err?.message ?? `Cancelled waiting for ${providerId} lock`
        }
      }
    }

    try {
      const result = await this.registry.get(providerId).run(req)
      if (result.error?.code === 'quota-exceeded') {
        this.locks.recordQuotaCooldown(providerId, result.error.message)
      }
      return result
    } finally {
      lease.release()
    }
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
