export { CLI_PROVIDER_IDS } from './common/types'
export { extractJsonCandidate } from './common/json-extract'
export type {
  CliAgentProvider,
  CliEffort,
  CliCapabilities,
  CliEvent,
  CliProviderId,
  CliRunError,
  CliRunRequest,
  CliRunResult,
  DetectionResult
} from './common/types'

export {
  whichBinary,
  probeVersion,
  compareSemver,
  isVersionAtLeast,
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

export { AntigravityProvider } from './main/providers/antigravity'
export { ClaudeCodeProvider } from './main/providers/claude-code'
export { CodexProvider, buildCodexArgs, prepareCodexJsonSchema } from './main/providers/codex'
export { FakeProvider, type FakeCall, type FakeScript, type FakeStep } from './main/providers/fake'
export { GeminiCliProvider } from './main/providers/gemini-cli'
export { OpenCodeProvider } from './main/providers/opencode'

export { CliAgentRegistry } from './main/registry'

export { parseAntigravityStreamJsonLine, type AntigravityParseContext, createAntigravityParseContext } from './main/streamParsers/antigravity-events'
export { parseClaudeStreamJsonLine } from './main/streamParsers/stream-json'
export { parseGeminiLine, parseGeminiJsonOutput, classifyGeminiError, type GeminiJsonOutput } from './main/streamParsers/gemini-events'
export {
  parseOpenCodeLine,
  parseOpenCodeJsonLine,
  createOpenCodeJsonContext,
  classifyOpenCodeError,
  type OpenCodeJsonContext
} from './main/streamParsers/opencode-events'
export { parseCodexLine, createCodexParseContext, classifyCodexError, type CodexParseContext } from './main/streamParsers/codex-events'
