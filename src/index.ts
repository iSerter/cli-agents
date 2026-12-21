export { CLI_PROVIDER_IDS } from './common/types'
export { extractJsonCandidate } from './common/json-extract'
export type {
  AgentErrorCode,
  AgentEvent,
  McpJsonFile,
  McpServerConfig,
  ProviderId,
  ProviderStatus
} from './common/external-types'
export type {
  CliAgentProvider,
  CliAuthMethod,
  CliCapabilities,
  CliEffort,
  CliEvent,
  CliExecutionMode,
  CliModelFamily,
  CliProviderId,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult,
  ManagedCliRun,
  OpenCodeAuthEntry,
  StructuredValidationOutcome
} from './common/types'

export {
  buildSanitizedChildEnv,
  isAllowedEnvKey
} from './main/envAllowlist'

export {
  inferModelFamily,
  resolveModelMetadata,
  type ResolvedModelInfo
} from './main/modelFamily'

export {
  buildSchemaRepairPrompt,
  evaluateStructuredResult,
  runWithSchemaValidationAndRepair,
  validateAgainstJsonSchema
} from './main/schemaValidator'

export {
  DEFAULT_PROVIDER_CONCURRENCY,
  ProviderLockManager,
  RunQueue,
  getProcessStartTime,
  isProcessOwnerAlive,
  type AcquiredProviderLease,
  type CooldownRecord,
  type LockOwnerRecord,
  type ProviderConcurrencyLimits,
  type ProviderLockManagerOptions,
  type RunQueueOptions
} from './main/runQueue'

export {
  whichBinary,
  probeVersion,
  compareSemver,
  isVersionAtLeast,
  stripTerminalNoise,
  parseClaudeAuthOutput,
  probeClaudeAuth,
  parseAntigravityAuthOutput,
  probeAntigravityAuth,
  probeAntigravityUsage,
  parseCodexAuthOutput,
  probeCodexAuth,
  parseOpenCodeAuthOutput,
  probeOpenCodeAuth,
  verifyOpenCodeModelSubscription,
  type AuthProbeFields,
  type VersionProbeResult
} from './main/detection'

export {
  ProcessManager,
  DEFAULT_TERMINATION_LADDER,
  type ManagedProcess,
  type ProcessExit,
  type SpawnOptions,
  type TerminationStep
} from './main/processManager'

export { AntigravityProvider, buildAntigravityArgs } from './main/providers/antigravity'
export {
  ClaudeCodeProvider,
  buildClaudeArgs,
  classifyClaudeResultError,
  parseClaudeJsonOutput,
  prepareClaudeJsonSchema
} from './main/providers/claude-code'
export { CodexProvider, buildCodexArgs, prepareCodexJsonSchema } from './main/providers/codex'
export {
  FakeProvider,
  type FakeCall,
  type FakeScript,
  type FakeStep,
  type FakeToolCall
} from './main/providers/fake'
export {
  OpenCodeProvider,
  buildOpenCodeArgs,
  buildOpenCodeIsolatedConfig
} from './main/providers/opencode'

export { CliAgentRegistry } from './main/registry'

export {
  parseAntigravityStreamJsonLine,
  classifyAntigravityError,
  type AntigravityParseContext,
  createAntigravityParseContext
} from './main/streamParsers/antigravity-events'
export {
  parseClaudeStreamJsonLine,
  classifyClaudeStreamError,
  createStreamParseContext,
  type StreamParseContext
} from './main/streamParsers/stream-json'
export {
  parseOpenCodeLine,
  parseOpenCodeJsonLine,
  createOpenCodeJsonContext,
  classifyOpenCodeError,
  type OpenCodeJsonContext
} from './main/streamParsers/opencode-events'
export {
  parseCodexLine,
  createCodexParseContext,
  classifyCodexError,
  type CodexParseContext
} from './main/streamParsers/codex-events'
