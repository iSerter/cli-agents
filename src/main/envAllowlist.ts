/**
 * Strict environment variable allowlist for spawned vendor CLIs (L2).
 *
 * Prevents two critical leaks:
 * 1. Ambient `*_API_KEY` shell variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
 *    `GEMINI_API_KEY`, `GOOGLE_API_KEY`, etc.) silently switching a CLI from
 *    subscription OAuth usage to pay-per-token API billing.
 * 2. Parent `CLAUDECODE` / `CLAUDE_CODE_*` session variables (sockets, entrypoints)
 *    breaking or coupling nested headless Claude Code invocations.
 */

const EXACT_ALLOWED_ENV_KEYS = new Set([
  // Standard POSIX runtime & locale
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TZ',
  'SSH_AUTH_SOCK',
  // OS XDG & vendor subscription credential paths
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'CODEX_HOME',
  // Headless Claude setup-token OAuth credential (explicitly subscription OAuth, not API key)
  'CLAUDE_CODE_OAUTH_TOKEN',
  // macOS Keychain / system encoding
  '__CF_USER_TEXT_ENCODING',
  'SECURITYSESSIONID',
  // Cross-platform Windows essentials
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP'
])

/** Stand-in test binary switches honored ONLY during Vitest runs. */
const VITEST_TEST_MODE_KEYS = new Set([
  'FAKE_CLAUDE_MODE',
  'FAKE_CODEX_MODE',
  'FAKE_OPENCODE_MODE',
  'FAKE_AGY_MODE'
])

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^OPENAI_API_KEY$/i,
  /^GEMINI_API_KEY$/i,
  /^GOOGLE_API_KEY$/i,
  /^OPENROUTER_API_KEY$/i,
  /^CLAUDECODE$/i,
  /^CLAUDE_CODE_(?!OAUTH_TOKEN$)/i
]

export function isAllowedEnvKey(key: string, isVitest = process.env.VITEST === 'true'): boolean {
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(key)) return false
  }
  if (EXACT_ALLOWED_ENV_KEYS.has(key)) return true
  if (isVitest && VITEST_TEST_MODE_KEYS.has(key)) return true
  return false
}

/**
 * Constructs a sanitized environment dictionary for a CLI child process.
 * Explicit `overrides` supplied by a provider adapter (e.g. per-run isolated
 * `XDG_CONFIG_HOME`) are applied after filtering and still checked against
 * forbidden API-key patterns.
 */
export function buildSanitizedChildEnv(
  cwd: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides?: Record<string, string>
): Record<string, string> {
  const isVitest = baseEnv.VITEST === 'true'
  const clean: Record<string, string> = {}

  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    if (isAllowedEnvKey(key, isVitest)) {
      clean[key] = value
    }
  }

  // Force PWD to match chdir'd cwd so Bun-based CLIs (opencode, claude) resolve
  // project root accurately.
  clean.PWD = cwd
  if (!clean.TERM) clean.TERM = 'dumb'

  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (FORBIDDEN_PATTERNS.some((p) => p.test(key))) {
        throw new Error(`Refusing to pass forbidden environment variable '${key}' to CLI subprocess`)
      }
      clean[key] = value
    }
  }

  return clean
}
