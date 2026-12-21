import type { AgentErrorCode, AgentEvent, ProviderId, McpServerConfig } from './external-types'

export type CliProviderId = Extract<
  ProviderId,
  'antigravity' | 'claude-code' | 'codex' | 'fake' | 'opencode'
>

/** Every CLI provider id, in a stable order (detection, doctor, validation). */
export const CLI_PROVIDER_IDS: readonly CliProviderId[] = [
  'antigravity',
  'claude-code',
  'codex',
  'fake',
  'opencode'
]

/**
 * Provider-neutral reasoning effort. Each provider maps it onto its own CLI
 * flag, or ignores it when the CLI has none.
 */
export type CliEffort = 'low' | 'medium' | 'high'

/**
 * Enforced execution permission mode. Defaults to `'read-only'` in v0.3 so
 * planning and review stages never execute arbitrary shell, file writes, or web
 * exfiltration tools.
 */
export type CliExecutionMode = 'read-only' | 'write'

/**
 * Canonical model family used for cross-family pairing and review checks.
 */
export type CliModelFamily = 'anthropic' | 'google' | 'openai' | 'other'

export type CliAuthMethod = 'subscription' | 'oauth' | 'api-key' | 'none' | 'unknown'

export type CliEvent = AgentEvent

export interface OpenCodeAuthEntry {
  providerLabel: string
  providerPrefix: string
  authType: 'subscription' | 'oauth' | 'api-key'
  status?: string
}

export interface DetectionResult {
  installed: boolean
  version?: string
  binaryPath?: string
  authStatus: 'ok' | 'missing' | 'unknown'
  authMethod?: CliAuthMethod
  subscriptionTier?: string
  loginExpiresAt?: string
  authDetail?: string
  accountEmail?: string
  openCodeProviders?: OpenCodeAuthEntry[]
  installHint?: string
  docsUrl?: string
  installUrl?: string
  /** Set when an installed CLI is older than `MINIMUM_VERSION`. */
  versionTooOld?: boolean
  minimumVersion?: string
}

export interface CliCapabilities {
  /** Honors `.mcp.json` in cwd. */
  mcp: boolean
  /** Emits machine-parsable JSON events (vs. raw text). */
  streamJson: boolean
  /** Honors SIGINT for graceful shutdown. */
  abortSignal: boolean
}

export interface StructuredValidationOutcome {
  ok: boolean
  data?: unknown
  errors?: string[]
}

export interface CliRunRequest {
  /** Project folder; subprocess cwd. */
  cwd: string
  /** The user prompt. */
  prompt: string
  /** System prompt; CLI providers accept this differently — adapters handle it. */
  systemPrompt?: string
  /** Optional MCP server configs to install into the project before launch. */
  mcpServers?: McpServerConfig[]
  /** Caller-provided abort signal. Adapters MUST honor this. */
  signal: AbortSignal
  /** Streaming event sink. */
  onEvent: (event: CliEvent) => void
  /** Optional model override (e.g. 'opus'). */
  model?: string
  /** Reasoning effort; see `CliEffort`. */
  effort?: CliEffort
  /**
   * Enforced execution mode. Defaults to `'read-only'` in v0.3.
   * Only `'write'` permits repository mutations or shell execution.
   */
  mode?: CliExecutionMode
  /**
   * Maximum wall-clock duration in ms before we forcibly terminate. Default
   * 10 minutes. Always wins against the model's own timeouts.
   */
  timeoutMs?: number
  /** Output mode: stream-json (default) or single JSON result with structured data. */
  outputMode?: 'stream-json' | 'json'
  /** JSON Schema object for structured output. */
  jsonSchema?: Record<string, any>
  /**
   * Caller-supplied structured validator (e.g. Zod `safeParse` wrapper).
   * When provided alongside or instead of `jsonSchema`, output is validated
   * and repaired once on failure.
   */
  validateOutput?: (candidate: unknown) => StructuredValidationOutcome
  /**
   * Whether to execute 1 automatic repair turn when `structuredOutput` fails
   * JSON parsing or schema validation. Defaults to `true`.
   */
  repairStructuredOutput?: boolean
  /**
   * Persist session state even on providers that default to `--ephemeral`
   * (e.g. Codex when a follow-up `resumeSessionId` turn is planned).
   */
  persistSession?: boolean
  /** Restrict CLI to specific tools (e.g. Read, Grep, Glob). */
  allowedTools?: string[]
  /** Bypass tool permission checks in `'write'` mode. Default false. */
  dangerousSkipPermissions?: boolean
  /**
   * Continue an earlier session (`claude --resume`, `agy --resume`,
   * `codex exec resume`, `opencode run --session`).
   */
  resumeSessionId?: string
}

export interface CliRunResult {
  exitCode: number
  durationMs: number
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
  /**
   * Uniform final assistant text across all providers in both `stream-json`
   * and `json` modes.
   */
  text?: string
  structuredOutput?: any
  rawOutput?: string
  /** Provider-reported usage label (e.g. "claude-pro: $0.12 of $100"). */
  subscriptionUsage?: string
  /**
   * Set when the provider reported the session as failed (e.g. Claude Code's
   * `is_error` result). `structuredOutput` is then left empty: an error
   * message is never an answer.
   */
  error?: CliRunError
  /** The provider's session id, for `resumeSessionId` on a follow-up turn. */
  sessionId?: string
  /** True when the run was stopped by `timeoutMs`. */
  timedOut?: boolean
  /** Actual model ID reported by the CLI stream/result when emitted. */
  reportedModel?: string
  /** Requested model ID from `CliRunRequest.model`. */
  configuredModel?: string
  /** Whether the resolved model came from CLI telemetry or caller config. */
  modelSource?: 'reported' | 'configured'
  /** Resolved model family (`anthropic`, `google`, `openai`, `other`). */
  family?: CliModelFamily
}

export interface CliRunError {
  code: AgentErrorCode
  message: string
  /** Upstream API status, when the provider reports one (429 for a usage limit). */
  status?: number
}

export interface ManagedCliRun {
  runId: string
  pid?: number
  result: Promise<CliRunResult>
  cancel(): Promise<void>
}

export interface CliAgentProvider {
  readonly id: CliProviderId
  readonly capabilities: CliCapabilities
  readonly minimumVersion: string
  detect(): Promise<DetectionResult>
  run(opts: CliRunRequest): Promise<CliRunResult>
  startRun?(opts: CliRunRequest): ManagedCliRun
  cancel(): Promise<void>
}
