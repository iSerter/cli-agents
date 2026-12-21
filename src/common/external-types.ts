export type ProviderId =
  | 'claude-code'
  | 'opencode'
  | 'antigravity'
  | 'codex'
  | 'fake'

export type AgentErrorCode =
  | 'provider-not-installed'
  | 'provider-not-authenticated'
  | 'provider-version-too-old'
  | 'rate-limited'
  | 'quota-exceeded'
  | 'context-overflow'
  | 'tool-validation-failed'
  | 'file-write-blocked'
  | 'subprocess-crashed'
  | 'cancelled'
  | 'no-provider'
  | 'unknown'

export type AgentEvent =
  | { kind: 'session-start'; provider: ProviderId; model?: string; cwd: string }
  | { kind: 'thinking'; text: string }
  /**
   * `final: true` marks a complete, self-contained answer (e.g. Claude Code's
   * `result` line) rather than a streamed delta or an intermediate turn.
   */
  | {
      kind: 'message'
      role: 'assistant' | 'system'
      text: string
      markdown?: boolean
      final?: boolean
    }
  | { kind: 'tool-call'; id: string; tool: string; input: unknown }
  | { kind: 'tool-result'; id: string; tool: string; output: unknown; ok: boolean }
  | { kind: 'file-changed'; path: string; changeType: 'create' | 'edit' | 'delete'; diff?: string }
  | { kind: 'phase'; phase: 'planning' | 'tool-use' | 'validating' | 'finalizing'; status: 'start' | 'end' }
  | { kind: 'progress'; label: string; current?: number; total?: number }
  | {
      kind: 'cost'
      tokensIn?: number
      tokensOut?: number
      usd?: number
      subscriptionUsage?: string
    }
  | {
      kind: 'error'
      code: AgentErrorCode
      message: string
      recoverable: boolean
      hint?: string
    }
  | { kind: 'session-end'; durationMs: number; ok: boolean }

export interface ProviderStatus {
  id: ProviderId
  available: boolean
  reason?:
    | 'not-installed'
    | 'not-authenticated'
    | 'api-key-disallowed'
    | 'version-mismatch'
    | 'ready'
  version?: string
  detail?: string
  authMethod?: 'subscription' | 'oauth' | 'api-key' | 'none' | 'unknown'
  subscriptionTier?: string
  loginExpiresAt?: string
  installHint?: string
  docsUrl?: string
  installUrl?: string
}

export interface McpServerConfig {
  command: string
  args: string[]
  env?: Record<string, string>
  type?: 'stdio'
}

export interface McpJsonFile {
  mcpServers: Record<string, McpServerConfig>
}
