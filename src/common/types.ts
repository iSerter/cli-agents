import type { AgentErrorCode, AgentEvent, ProviderId, McpServerConfig } from './external-types'

export type CliProviderId = Extract<
  ProviderId,
  'antigravity' | 'claude-code' | 'codex' | 'fake' | 'gemini-cli' | 'opencode'
>

/** Every CLI provider id, in a stable order (detection, doctor, validation). */
export const CLI_PROVIDER_IDS: readonly CliProviderId[] = [
  'antigravity',
  'claude-code',
  'codex',
  'fake',
  'gemini-cli',
  'opencode'
]

/**
 * Provider-neutral reasoning effort. Each provider maps it onto its own CLI
 * flag, or ignores it when the CLI has none.
 */
export type CliEffort = 'low' | 'medium' | 'high'

export type CliEvent = AgentEvent

export interface DetectionResult {
  installed: boolean
  version?: string
  binaryPath?: string
  authStatus: 'ok' | 'missing' | 'unknown'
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
   * Maximum wall-clock duration in ms before we forcibly terminate. Default
   * 10 minutes. Always wins against the model's own timeouts.
   */
  timeoutMs?: number
  /** Output mode: stream-json (default) or single JSON result with structured data. */
  outputMode?: 'stream-json' | 'json'
  /** JSON Schema object for structured output. */
  jsonSchema?: Record<string, any>
  /** Restrict CLI to specific tools (e.g. Read, Grep, Glob). */
  allowedTools?: string[]
  /** Bypass tool permission checks. Default false (restricted/safe). */
  dangerousSkipPermissions?: boolean
  /**
   * Continue an earlier session (Claude Code `--resume`), so a follow-up turn
   * keeps everything the agent already read instead of starting over.
   */
  resumeSessionId?: string
}

export interface CliRunResult {
  exitCode: number
  durationMs: number
  tokensIn?: number
  tokensOut?: number
  costUsd?: number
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
}

export interface CliRunError {
  code: AgentErrorCode
  message: string
  /** Upstream API status, when the provider reports one (429 for a usage limit). */
  status?: number
}

export interface CliAgentProvider {
  readonly id: CliProviderId
  readonly capabilities: CliCapabilities
  readonly minimumVersion: string
  detect(): Promise<DetectionResult>
  run(opts: CliRunRequest): Promise<CliRunResult>
  cancel(): Promise<void>
}
