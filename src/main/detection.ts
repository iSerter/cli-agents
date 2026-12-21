import { spawn } from 'child_process'
import { existsSync } from 'fs'

/**
 * Locate an executable on PATH using the system `which`/`where` commands.
 * Returns an absolute path or null. We never guess paths — if the binary
 * moved, callers should re-detect.
 */
export async function whichBinary(binary: string): Promise<string | null> {
  const isWindows = process.platform === 'win32'
  const cmd = isWindows ? 'where' : 'which'
  return new Promise((resolve) => {
    const proc = spawn(cmd, [binary], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve(null)
    }, 5000)

    proc.stdout.on('data', (d) => {
      out += d.toString('utf-8')
    })
    proc.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        resolve(null)
        return
      }
      const lines = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      const first = lines[0]
      if (!first) {
        resolve(null)
        return
      }
      // Defensive — ensure the path actually exists.
      if (!existsSync(first)) {
        resolve(null)
        return
      }
      resolve(first)
    })
  })
}

export interface VersionProbeOptions {
  /** Absolute path of the binary to probe. */
  binary: string
  /** Args passed to print the version (e.g. ['--version']). */
  args?: string[]
  /** ms to wait before giving up. Default 5s. */
  timeoutMs?: number
}

export interface VersionProbeResult {
  ok: boolean
  /** Trimmed first non-empty line of stdout/stderr, e.g. "1.2.3" or "claude-code 1.2.3". */
  raw?: string
  /** Parsed semver-like string when one was detected. */
  version?: string
  /** Process exit code (null if killed). */
  exitCode: number | null
}

/**
 * Spawn `<binary> <args>` and capture stdout/stderr to detect the version.
 * Resilient — many CLIs print to stderr, some take time to boot.
 */
export async function probeVersion(opts: VersionProbeOptions): Promise<VersionProbeResult> {
  const timeoutMs = opts.timeoutMs ?? 5000
  return new Promise((resolve) => {
    const proc = spawn(opts.binary, opts.args ?? ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (d) => {
      stdout += d.toString('utf-8')
    })
    proc.stderr.on('data', (d) => {
      stderr += d.toString('utf-8')
    })

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, timeoutMs)

    proc.on('error', () => {
      clearTimeout(timer)
      resolve({ ok: false, exitCode: null })
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      const combined = (stdout + '\n' + stderr).trim()
      const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim()
      const version = firstLine ? extractSemver(firstLine) : undefined
      resolve({
        ok: code === 0 || !!version,
        raw: firstLine,
        version,
        exitCode: code
      })
    })
  })
}

function extractSemver(s: string): string | undefined {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(s)
  return m?.[1]
}

/**
 * Compare two semver-like strings. Treats missing components as 0. Returns
 * -1 if a < b, 0 if equal, 1 if a > b. Prerelease tags are stripped — for
 * our use case "older than min" is sufficient resolution.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (s: string): number[] => {
    const core = s.split(/[-+]/)[0]
    return core.split('.').map((part) => {
      const n = parseInt(part, 10)
      return Number.isFinite(n) ? n : 0
    })
  }
  const aP = parse(a)
  const bP = parse(b)
  const len = Math.max(aP.length, bP.length)
  for (let i = 0; i < len; i++) {
    const x = aP[i] ?? 0
    const y = bP[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

export function isVersionAtLeast(actual: string | undefined, minimum: string): boolean {
  if (!actual) return false
  return compareSemver(actual, minimum) >= 0
}
