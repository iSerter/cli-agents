import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import type { CliAuthMethod, DetectionResult, OpenCodeAuthEntry } from '../common/types'
import { buildSanitizedChildEnv } from './envAllowlist'

const ANSI_AND_SPINNER = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]|\\r|[\\u2800-\\u28FF]`,
  'g'
)

export function stripTerminalNoise(raw: string): string {
  return raw.replace(ANSI_AND_SPINNER, '').trim()
}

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
      if (!existsSync(first)) {
        resolve(null)
        return
      }
      resolve(first)
    })
  })
}

export interface CommandProbeResult {
  exitCode: number | null
  stdout: string
  stderr: string
  combined: string
}

export async function runProbeCommand(
  binary: string,
  args: string[],
  timeoutMs = 5000
): Promise<CommandProbeResult> {
  return new Promise((resolve) => {
    const probeCwd = tmpdir()
    const env = buildSanitizedChildEnv(probeCwd)
    const proc = spawn(binary, args, {
      cwd: probeCwd,
      env,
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
      resolve({ exitCode: null, stdout: '', stderr: '', combined: '' })
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      const cleanOut = stripTerminalNoise(stdout)
      const cleanErr = stripTerminalNoise(stderr)
      resolve({
        exitCode: code,
        stdout: cleanOut,
        stderr: cleanErr,
        combined: [cleanOut, cleanErr].filter(Boolean).join('\n').trim()
      })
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
 */
export async function probeVersion(opts: VersionProbeOptions): Promise<VersionProbeResult> {
  const res = await runProbeCommand(opts.binary, opts.args ?? ['--version'], opts.timeoutMs ?? 5000)
  const firstLine = res.combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim()
  const version = firstLine ? extractSemver(firstLine) : undefined
  return {
    ok: res.exitCode === 0 || !!version,
    raw: firstLine,
    version,
    exitCode: res.exitCode
  }
}

export type AuthProbeFields = Pick<
  DetectionResult,
  | 'authStatus'
  | 'authMethod'
  | 'subscriptionTier'
  | 'loginExpiresAt'
  | 'authDetail'
  | 'accountEmail'
  | 'openCodeProviders'
>

/**
 * Zero-token Claude Code subscription auth check (`claude auth status --json`).
 */
export function parseClaudeAuthOutput(raw: string): AuthProbeFields {
  const trimmed = stripTerminalNoise(raw)
  if (!trimmed) return { authStatus: 'unknown', authMethod: 'unknown' }
  try {
    const json = JSON.parse(trimmed)
    if (!json || typeof json !== 'object' || typeof json.loggedIn !== 'boolean') {
      return { authStatus: 'unknown', authMethod: 'unknown' }
    }
    if (!json.loggedIn) {
      return {
        authStatus: 'missing',
        authMethod: 'none',
        authDetail: 'Not logged in to Claude Code (`claude login`).'
      }
    }
    const methodRaw = String(json.authMethod ?? '')
    const isSubscription = methodRaw === 'claude.ai' || methodRaw === 'oauth' || json.storedClaudeAiLogin === true
    const authMethod: CliAuthMethod = isSubscription
      ? 'subscription'
      : methodRaw.toLowerCase().includes('api')
        ? 'api-key'
        : 'oauth'
    const tier = typeof json.planTier === 'string'
      ? json.planTier
      : typeof json.subscriptionType === 'string'
        ? json.subscriptionType
        : undefined
    const loginExpiresAt = typeof json.loginExpiresAt === 'string' ? json.loginExpiresAt : undefined
    const accountEmail = typeof json.email === 'string' ? json.email : undefined

    return {
      authStatus: 'ok',
      authMethod,
      ...(tier ? { subscriptionTier: tier } : {}),
      ...(loginExpiresAt ? { loginExpiresAt } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      authDetail: isSubscription
        ? `Signed in via ${methodRaw || 'claude.ai'}${tier ? ` (${tier})` : ''}`
        : `Authenticated via ${methodRaw || 'non-subscription method'}`
    }
  } catch {
    return { authStatus: 'unknown', authMethod: 'unknown' }
  }
}

export async function probeClaudeAuth(binary: string): Promise<AuthProbeFields> {
  const res = await runProbeCommand(binary, ['auth', 'status', '--json'], 4000)
  return parseClaudeAuthOutput(res.stdout || res.combined)
}

/**
 * Zero-token Antigravity CLI subscription auth check (`agy login --status`).
 */
export function parseAntigravityAuthOutput(raw: string, exitCode: number | null): AuthProbeFields {
  const clean = stripTerminalNoise(raw)
  if (!clean) return { authStatus: 'unknown', authMethod: 'unknown' }

  if (/not signed in|not logged in|please sign in|logged out|unauthenticated/i.test(clean)) {
    return {
      authStatus: 'missing',
      authMethod: 'none',
      authDetail: 'Not signed in to Antigravity CLI (`agy login`).'
    }
  }

  const signedInMatch = /(?:^|\s)Signed in(?:\s+as\s+([^\s(]+))?(?:\s*\(([^)]+)\))?/i.exec(clean)
  if (signedInMatch) {
    const email = signedInMatch[1]
    const mechanism = signedInMatch[2] ?? 'Google OAuth'
    const isApiKey = /api[\s_-]*key/i.test(mechanism)
    return {
      authStatus: 'ok',
      authMethod: isApiKey ? 'api-key' : 'subscription',
      ...(email ? { accountEmail: email } : {}),
      authDetail: clean.split(/\r?\n/).find((l) => /signed in/i.test(l))?.trim() ?? clean
    }
  }

  if (exitCode !== null && exitCode !== 0 && /login|auth/i.test(clean)) {
    return {
      authStatus: 'missing',
      authMethod: 'none',
      authDetail: clean
    }
  }

  return { authStatus: 'unknown', authMethod: 'unknown' }
}

export async function probeAntigravityAuth(binary: string): Promise<AuthProbeFields> {
  const res = await runProbeCommand(binary, ['login', '--status'], 4000)
  return parseAntigravityAuthOutput(res.combined, res.exitCode)
}

export async function probeAntigravityUsage(binary: string): Promise<Record<string, unknown> | string | null> {
  const res = await runProbeCommand(binary, ['usage', '--json'], 4500)
  if (res.exitCode !== 0 || !res.stdout) return null
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>
  } catch {
    return res.stdout
  }
}

/**
 * Zero-token Codex CLI subscription auth check (`codex login status`).
 */
export function parseCodexAuthOutput(raw: string): AuthProbeFields {
  const clean = stripTerminalNoise(raw)
  if (!clean) return { authStatus: 'unknown', authMethod: 'unknown' }

  if (/not logged in|logged out|no active login|unauthenticated/i.test(clean)) {
    return {
      authStatus: 'missing',
      authMethod: 'none',
      authDetail: 'Not logged in to Codex CLI (`codex login`).'
    }
  }

  if (/api[\s_-]*key/i.test(clean) && !/chatgpt|subscription|oauth/i.test(clean)) {
    return {
      authStatus: 'ok',
      authMethod: 'api-key',
      authDetail: clean
    }
  }

  if (/logged in|signed in|chatgpt|oauth|authenticated/i.test(clean)) {
    return {
      authStatus: 'ok',
      authMethod: 'subscription',
      authDetail: clean
    }
  }

  return { authStatus: 'unknown', authMethod: 'unknown' }
}

export async function probeCodexAuth(binary: string): Promise<AuthProbeFields> {
  const res = await runProbeCommand(binary, ['login', 'status'], 4000)
  return parseCodexAuthOutput(res.combined)
}

const OPENCODE_SUBSCRIPTION_LABEL_TO_PREFIX: ReadonlyArray<{
  match: RegExp
  prefix: string
  alwaysSubscription?: boolean
}> = [
  { match: /^opencode\s+go$/i, prefix: 'opencode-go', alwaysSubscription: true },
  { match: /^github\s+copilot/i, prefix: 'github-copilot', alwaysSubscription: true },
  { match: /^chatgpt/i, prefix: 'openai', alwaysSubscription: true },
  { match: /^openai$/i, prefix: 'openai' },
  { match: /^anthropic$/i, prefix: 'anthropic' },
  { match: /^gemini|^google/i, prefix: 'google' },
  { match: /^groq$/i, prefix: 'groq' },
  { match: /^cerebras$/i, prefix: 'cerebras' },
  { match: /^nvidia$/i, prefix: 'nvidia' },
  { match: /^openrouter$/i, prefix: 'openrouter' }
]

/**
 * Parses `opencode auth list` rows.
 * Note: OpenCode Go (`opencode-go/*`) is OpenCode's flat-rate subscription plan,
 * even though `opencode auth list` prints `"API key"` in its credential column.
 */
export function parseOpenCodeAuthOutput(raw: string): AuthProbeFields {
  const clean = stripTerminalNoise(raw)
  if (!clean) return { authStatus: 'unknown', authMethod: 'unknown' }

  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.replace(/[│┌┐└┘├┤┬┴┼╭╮╯╰─]/g, ' ').trim())
    .filter(Boolean)

  const entries: OpenCodeAuthEntry[] = []
  for (const line of lines) {
    // Typical format: "OpenCode Go     API key                     stored"
    const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean)
    if (cols.length < 2) continue
    const label = cols[0]!
    const kindCol = cols[1]!
    const statusCol = cols[2]
    if (!/api\s*key|oauth|token|stored|subscription/i.test(`${kindCol} ${statusCol ?? ''}`)) {
      continue
    }

    const mapped = OPENCODE_SUBSCRIPTION_LABEL_TO_PREFIX.find((m) => m.match.test(label))
    const prefix = mapped?.prefix ?? label.toLowerCase().replace(/\s+/g, '-')
    const isOAuth = /oauth/i.test(kindCol)
    const authType: OpenCodeAuthEntry['authType'] = mapped?.alwaysSubscription
      ? 'subscription'
      : isOAuth
        ? 'oauth'
        : 'api-key'

    entries.push({
      providerLabel: label,
      providerPrefix: prefix,
      authType,
      ...(statusCol ? { status: statusCol } : {})
    })
  }

  if (entries.length === 0) {
    if (/no credentials|no providers|empty|not authenticated/i.test(clean)) {
      return {
        authStatus: 'missing',
        authMethod: 'none',
        openCodeProviders: [],
        authDetail: 'No credentials configured in OpenCode (`opencode auth login`).'
      }
    }
    return { authStatus: 'unknown', authMethod: 'unknown' }
  }

  const hasSub = entries.some((e) => e.authType === 'subscription' || e.authType === 'oauth')
  return {
    authStatus: 'ok',
    authMethod: hasSub ? 'subscription' : 'api-key',
    openCodeProviders: entries,
    authDetail: entries.map((e) => `${e.providerLabel} (${e.authType})`).join(', ')
  }
}

export async function probeOpenCodeAuth(binary: string): Promise<AuthProbeFields> {
  const res = await runProbeCommand(binary, ['auth', 'list'], 4000)
  return parseOpenCodeAuthOutput(res.combined)
}

/**
 * Verifies that a configured OpenCode `<provider>/<model>` string resolves to a
 * subscription/OAuth integration (such as `opencode-go/*`, `github-copilot/*`, or
 * OAuth-backed `openai/*`) rather than a pay-per-token stored API key.
 */
export function verifyOpenCodeModelSubscription(
  detection: DetectionResult,
  modelId: string | undefined
): { allowed: boolean; reason: string } {
  if (!modelId || !modelId.includes('/')) {
    return {
      allowed: false,
      reason: `OpenCode agent must specify an explicit '<provider>/<model>' string (got '${modelId ?? '(empty)'}').`
    }
  }
  const prefix = modelId.split('/')[0]!.toLowerCase()
  const modelLeaf = modelId.slice(prefix.length + 1).toLowerCase()

  // Built-in OpenCode free hosted models (`opencode/*-free`, `opencode/big-pickle`)
  // require zero API key and incur zero per-token billing even without an entry in `opencode auth list`.
  if (prefix === 'opencode' && (modelLeaf.endsWith('-free') || modelLeaf === 'big-pickle')) {
    return {
      allowed: true,
      reason: `Verified built-in free OpenCode model '${modelId}' (zero API-key billing).`
    }
  }

  const providers = detection.openCodeProviders ?? []

  if (providers.length === 0) {
    if (prefix === 'opencode-go' || prefix === 'github-copilot') {
      return {
        allowed: detection.authStatus !== 'missing',
        reason:
          detection.authStatus === 'missing'
            ? `OpenCode has no stored login for '${prefix}'.`
            : `Allowed subscription prefix '${prefix}' (provider list unavailable).`
      }
    }
    return {
      allowed: false,
      reason: `Cannot verify subscription auth for OpenCode provider '${prefix}'.`
    }
  }

  const match = providers.find((p) => p.providerPrefix.toLowerCase() === prefix)
  if (!match) {
    return {
      allowed: false,
      reason: `OpenCode provider '${prefix}' is not authenticated in \`opencode auth list\`.`
    }
  }

  if (match.authType === 'subscription' || match.authType === 'oauth') {
    return {
      allowed: true,
      reason: `Verified OpenCode subscription provider '${match.providerLabel}' (${match.authType}).`
    }
  }

  return {
    allowed: false,
    reason: `OpenCode provider '${match.providerLabel}' (${prefix}/*) uses a stored pay-per-token API key, which violates SmartFlows subscription-only policy.`
  }
}

function extractSemver(s: string): string | undefined {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(s)
  return m?.[1]
}

/**
 * Compare two semver-like strings. Treats missing components as 0. Returns
 * -1 if a < b, 0 if equal, 1 if a > b. Prerelease tags are stripped.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (s: string): number[] => {
    const core = s.split(/[-+]/)[0]!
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
