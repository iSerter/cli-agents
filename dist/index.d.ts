import { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';

type ProviderId = 'claude-code' | 'opencode' | 'antigravity' | 'codex' | 'fake';
type AgentErrorCode = 'provider-not-installed' | 'provider-not-authenticated' | 'provider-version-too-old' | 'rate-limited' | 'quota-exceeded' | 'context-overflow' | 'tool-validation-failed' | 'file-write-blocked' | 'subprocess-crashed' | 'cancelled' | 'no-provider' | 'unknown';
type AgentEvent = {
    kind: 'session-start';
    provider: ProviderId;
    model?: string;
    cwd: string;
} | {
    kind: 'thinking';
    text: string;
}
/**
 * `final: true` marks a complete, self-contained answer (e.g. Claude Code's
 * `result` line) rather than a streamed delta or an intermediate turn.
 */
 | {
    kind: 'message';
    role: 'assistant' | 'system';
    text: string;
    markdown?: boolean;
    final?: boolean;
} | {
    kind: 'tool-call';
    id: string;
    tool: string;
    input: unknown;
} | {
    kind: 'tool-result';
    id: string;
    tool: string;
    output: unknown;
    ok: boolean;
} | {
    kind: 'file-changed';
    path: string;
    changeType: 'create' | 'edit' | 'delete';
    diff?: string;
} | {
    kind: 'phase';
    phase: 'planning' | 'tool-use' | 'validating' | 'finalizing';
    status: 'start' | 'end';
} | {
    kind: 'progress';
    label: string;
    current?: number;
    total?: number;
} | {
    kind: 'cost';
    tokensIn?: number;
    tokensOut?: number;
    usd?: number;
    subscriptionUsage?: string;
} | {
    kind: 'error';
    code: AgentErrorCode;
    message: string;
    recoverable: boolean;
    hint?: string;
} | {
    kind: 'session-end';
    durationMs: number;
    ok: boolean;
};
interface ProviderStatus {
    id: ProviderId;
    available: boolean;
    reason?: 'not-installed' | 'not-authenticated' | 'api-key-disallowed' | 'version-mismatch' | 'ready';
    version?: string;
    detail?: string;
    authMethod?: 'subscription' | 'oauth' | 'api-key' | 'none' | 'unknown';
    subscriptionTier?: string;
    loginExpiresAt?: string;
    installHint?: string;
    docsUrl?: string;
    installUrl?: string;
}
interface McpServerConfig {
    command: string;
    args: string[];
    env?: Record<string, string>;
    type?: 'stdio';
}
interface McpJsonFile {
    mcpServers: Record<string, McpServerConfig>;
}

type CliProviderId = Extract<ProviderId, 'antigravity' | 'claude-code' | 'codex' | 'fake' | 'opencode'>;
/** Every CLI provider id, in a stable order (detection, doctor, validation). */
declare const CLI_PROVIDER_IDS: readonly CliProviderId[];
/**
 * Provider-neutral reasoning effort. Each provider maps it onto its own CLI
 * flag, or ignores it when the CLI has none.
 */
type CliEffort = 'low' | 'medium' | 'high';
/**
 * Enforced execution permission mode. Defaults to `'read-only'` in v0.3 so
 * planning and review stages never execute arbitrary shell, file writes, or web
 * exfiltration tools.
 */
type CliExecutionMode = 'read-only' | 'write';
/**
 * Canonical model family used for cross-family pairing and review checks.
 */
type CliModelFamily = 'anthropic' | 'google' | 'openai' | 'other';
type CliAuthMethod = 'subscription' | 'oauth' | 'api-key' | 'none' | 'unknown';
type CliEvent = AgentEvent;
interface OpenCodeAuthEntry {
    providerLabel: string;
    providerPrefix: string;
    authType: 'subscription' | 'oauth' | 'api-key';
    status?: string;
}
interface DetectionResult {
    installed: boolean;
    version?: string;
    binaryPath?: string;
    authStatus: 'ok' | 'missing' | 'unknown';
    authMethod?: CliAuthMethod;
    subscriptionTier?: string;
    loginExpiresAt?: string;
    authDetail?: string;
    accountEmail?: string;
    openCodeProviders?: OpenCodeAuthEntry[];
    installHint?: string;
    docsUrl?: string;
    installUrl?: string;
    /** Set when an installed CLI is older than `MINIMUM_VERSION`. */
    versionTooOld?: boolean;
    minimumVersion?: string;
}
interface CliCapabilities {
    /** Honors `.mcp.json` in cwd. */
    mcp: boolean;
    /** Emits machine-parsable JSON events (vs. raw text). */
    streamJson: boolean;
    /** Honors SIGINT for graceful shutdown. */
    abortSignal: boolean;
}
interface StructuredValidationOutcome {
    ok: boolean;
    data?: unknown;
    errors?: string[];
}
interface CliRunRequest {
    /** Project folder; subprocess cwd. */
    cwd: string;
    /** The user prompt. */
    prompt: string;
    /** System prompt; CLI providers accept this differently — adapters handle it. */
    systemPrompt?: string;
    /** Optional MCP server configs to install into the project before launch. */
    mcpServers?: McpServerConfig[];
    /** Caller-provided abort signal. Adapters MUST honor this. */
    signal: AbortSignal;
    /** Streaming event sink. */
    onEvent: (event: CliEvent) => void;
    /** Optional model override (e.g. 'opus'). */
    model?: string;
    /** Reasoning effort; see `CliEffort`. */
    effort?: CliEffort;
    /**
     * Enforced execution mode. Defaults to `'read-only'` in v0.3.
     * Only `'write'` permits repository mutations or shell execution.
     */
    mode?: CliExecutionMode;
    /**
     * Maximum wall-clock duration in ms before we forcibly terminate. Default
     * 10 minutes. Always wins against the model's own timeouts.
     */
    timeoutMs?: number;
    /** Output mode: stream-json (default) or single JSON result with structured data. */
    outputMode?: 'stream-json' | 'json';
    /** JSON Schema object for structured output. */
    jsonSchema?: Record<string, any>;
    /**
     * Caller-supplied structured validator (e.g. Zod `safeParse` wrapper).
     * When provided alongside or instead of `jsonSchema`, output is validated
     * and repaired once on failure.
     */
    validateOutput?: (candidate: unknown) => StructuredValidationOutcome;
    /**
     * Whether to execute 1 automatic repair turn when `structuredOutput` fails
     * JSON parsing or schema validation. Defaults to `true`.
     */
    repairStructuredOutput?: boolean;
    /**
     * Persist session state even on providers that default to `--ephemeral`
     * (e.g. Codex when a follow-up `resumeSessionId` turn is planned).
     */
    persistSession?: boolean;
    /** Restrict CLI to specific tools (e.g. Read, Grep, Glob). */
    allowedTools?: string[];
    /** Bypass tool permission checks in `'write'` mode. Default false. */
    dangerousSkipPermissions?: boolean;
    /**
     * Continue an earlier session (`claude --resume`, `agy --resume`,
     * `codex exec resume`, `opencode run --session`).
     */
    resumeSessionId?: string;
}
interface CliRunResult {
    exitCode: number;
    durationMs: number;
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
    /**
     * Uniform final assistant text across all providers in both `stream-json`
     * and `json` modes.
     */
    text?: string;
    structuredOutput?: any;
    rawOutput?: string;
    /** Provider-reported usage label (e.g. "claude-pro: $0.12 of $100"). */
    subscriptionUsage?: string;
    /**
     * Set when the provider reported the session as failed (e.g. Claude Code's
     * `is_error` result). `structuredOutput` is then left empty: an error
     * message is never an answer.
     */
    error?: CliRunError;
    /** The provider's session id, for `resumeSessionId` on a follow-up turn. */
    sessionId?: string;
    /** True when the run was stopped by `timeoutMs`. */
    timedOut?: boolean;
    /** Actual model ID reported by the CLI stream/result when emitted. */
    reportedModel?: string;
    /** Requested model ID from `CliRunRequest.model`. */
    configuredModel?: string;
    /** Whether the resolved model came from CLI telemetry or caller config. */
    modelSource?: 'reported' | 'configured';
    /** Resolved model family (`anthropic`, `google`, `openai`, `other`). */
    family?: CliModelFamily;
}
interface CliRunError {
    code: AgentErrorCode;
    message: string;
    /** Upstream API status, when the provider reports one (429 for a usage limit). */
    status?: number;
}
interface ManagedCliRun {
    runId: string;
    pid?: number;
    result: Promise<CliRunResult>;
    cancel(): Promise<void>;
}
interface CliAgentProvider {
    readonly id: CliProviderId;
    readonly capabilities: CliCapabilities;
    readonly minimumVersion: string;
    detect(): Promise<DetectionResult>;
    run(opts: CliRunRequest): Promise<CliRunResult>;
    startRun?(opts: CliRunRequest): ManagedCliRun;
    cancel(): Promise<void>;
}

/**
 * Pulls a JSON value out of free-form CLI text: strips ANSI escapes, prefers
 * a fenced (` ```json `) block when one exists, then falls back to the
 * largest balanced `{…}` / `[…]` span that parses. When nothing in the text is
 * well-formed JSON, the largest span gets its brackets closed
 * ({@link closeUnbalancedSpan}) — a model that stopped one or two closers short
 * has still answered, and a syntax error there would otherwise cost every
 * repair turn. Returns `undefined` when nothing in the text can be read as
 * JSON.
 *
 * Used when a CLI has no machine-readable output mode (or its structured
 * channel came back empty) but the model still printed the answer as text —
 * e.g. `opencode run` in its default format.
 */
declare function extractJsonCandidate(text: string): unknown;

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
declare function isAllowedEnvKey(key: string, isVitest?: boolean): boolean;
/**
 * Constructs a sanitized environment dictionary for a CLI child process.
 * Explicit `overrides` supplied by a provider adapter (e.g. per-run isolated
 * `XDG_CONFIG_HOME`) are applied after filtering and still checked against
 * forbidden API-key patterns.
 */
declare function buildSanitizedChildEnv(cwd: string, baseEnv?: NodeJS.ProcessEnv, overrides?: Record<string, string>): Record<string, string>;

interface ResolvedModelInfo {
    reportedModel?: string;
    configuredModel?: string;
    modelSource?: 'reported' | 'configured';
    family?: CliModelFamily;
}
/**
 * Infers the underlying model family from a model identifier (including
 * prefixed strings like `opencode-go/gpt-6-luna` or `anthropic/claude-opus`)
 * with provider fallback when the model name is omitted.
 */
declare function inferModelFamily(model: string | undefined, provider?: CliProviderId): CliModelFamily;
declare function resolveModelMetadata(provider: CliProviderId, configuredModel?: string, reportedModel?: string): ResolvedModelInfo;

/**
 * Lightweight, zero-dependency recursive JSON Schema validator covering the
 * draft-07 / 2020-12 subset used across CLI structured outputs (`type`,
 * `required`, `properties`, `additionalProperties`, `items`, `enum`, `const`,
 * `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `anyOf`, `oneOf`).
 */
declare function validateAgainstJsonSchema(value: unknown, schema: Record<string, any>, path?: string): StructuredValidationOutcome;
/**
 * Extracts and validates `structuredOutput` from a single provider run result.
 */
declare function evaluateStructuredResult(result: CliRunResult, req: Pick<CliRunRequest, 'jsonSchema' | 'validateOutput'>): StructuredValidationOutcome;
declare function buildSchemaRepairPrompt(originalResult: CliRunResult, errors: string[], jsonSchema?: Record<string, any>): string;
/**
 * Wraps a provider's single-attempt execution with L5 schema validation and
 * up to 1 automatic repair retry when `jsonSchema` or `validateOutput` is set.
 */
declare function runWithSchemaValidationAndRepair(executeOnce: (req: CliRunRequest) => Promise<CliRunResult>, req: CliRunRequest, supportsSessionResume?: boolean): Promise<CliRunResult>;

declare class CliAgentRegistry {
    private readonly providers;
    private readonly detectionCache;
    private readonly TTL_MS;
    constructor(providers?: Partial<Record<CliProviderId, CliAgentProvider>>);
    get(id: CliProviderId): CliAgentProvider;
    list(): CliAgentProvider[];
    detect(id: CliProviderId, opts?: {
        force?: boolean;
    }): Promise<DetectionResult>;
    detectAll(opts?: {
        force?: boolean;
    }): Promise<Record<CliProviderId, DetectionResult>>;
    /**
     * Convert detection results to the `ProviderStatus` shape used elsewhere
     * by callers (a settings screen, `smartflows doctor`).
     */
    getProviderStatuses(opts?: {
        force?: boolean;
        requireSubscriptionAuth?: boolean;
    }): Promise<ProviderStatus[]>;
    invalidateCache(id?: CliProviderId): void;
    /**
     * Cancel any active subprocess across every provider — call on shutdown.
     */
    cancelAll(): Promise<void>;
}

interface LockOwnerRecord {
    pid: number;
    processStartTime: string;
    runId: string;
    provider: CliProviderId;
    acquiredAt: string;
}
interface CooldownRecord {
    provider: CliProviderId;
    untilMs: number;
    reason: string;
    recordedAt: string;
}
type ProviderConcurrencyLimits = Partial<Record<CliProviderId, number>>;
declare const DEFAULT_PROVIDER_CONCURRENCY: Record<CliProviderId, number>;
/**
 * Queries the OS start timestamp for `pid` (e.g. `Mon Dec 21 09:00:00 2026` on
 * macOS/Linux) so lock recovery detects PID reuse after a crash or reboot.
 * Returns `null` if the process does not exist.
 */
declare function getProcessStartTime(pid: number): string | null;
/**
 * Verifies whether `{ pid, processStartTime }` is still the exact live OS process.
 */
declare function isProcessOwnerAlive(pid: number, expectedStartTime?: string): boolean;
interface ProviderLockManagerOptions {
    /** Directory holding cross-process lockfiles. Defaults to `~/.smartflows/locks`. */
    lockDir?: string;
    /** Per-provider concurrency limits. */
    concurrency?: ProviderConcurrencyLimits;
    /** Polling interval while waiting for a busy slot (ms). Default 150ms. */
    pollIntervalMs?: number;
    /** Default cooldown duration on `quota-exceeded` (ms). Default 60_000ms. */
    quotaCooldownMs?: number;
}
interface AcquiredProviderLease {
    provider: CliProviderId;
    slot: number;
    lockPath: string;
    runId: string;
    release(): void;
}
/**
 * Cross-process provider concurrency & `$CODEX_HOME` lockfile manager (L8).
 *
 * Uses numbered atomic lockfiles `<lockDir>/<provider>.slot-<N>.lock` (`0700` dir,
 * `wx` exclusive file creation) so concurrent `smartflows` CLI, `SKILL.md`, and
 * `smartflows serve` processes never exceed provider limits or corrupt
 * `$CODEX_HOME/auth.json`.
 */
declare class ProviderLockManager {
    readonly lockDir: string;
    private readonly limits;
    private readonly pollIntervalMs;
    private readonly quotaCooldownMs;
    constructor(opts?: ProviderLockManagerOptions);
    private ensureDir;
    getLimit(provider: CliProviderId): number;
    private slotPath;
    private cooldownPath;
    getCooldownRemainingMs(provider: CliProviderId): number;
    recordQuotaCooldown(provider: CliProviderId, reason: string, durationMs?: number): void;
    clearQuotaCooldown(provider: CliProviderId): void;
    /**
     * Reaps any stale slot lockfiles owned by dead or recycled PIDs.
     */
    reapStaleLocks(provider?: CliProviderId): number;
    private tryReapLockFile;
    tryAcquire(provider: CliProviderId, runId?: string): AcquiredProviderLease | null;
    acquire(provider: CliProviderId, opts?: {
        signal?: AbortSignal;
        runId?: string;
        waitForCooldown?: boolean;
    }): Promise<AcquiredProviderLease>;
}
interface RunQueueOptions extends ProviderLockManagerOptions {
    registry: CliAgentRegistry;
}
/**
 * Coordinates CLI executions across per-provider concurrency lockfiles and
 * records `quota-exceeded` backoff windows automatically.
 */
declare class RunQueue {
    readonly locks: ProviderLockManager;
    private readonly registry;
    constructor(opts: RunQueueOptions);
    enqueue(providerId: CliProviderId, req: CliRunRequest, opts?: {
        runId?: string;
        honorCooldown?: boolean;
    }): Promise<CliRunResult>;
}

declare function stripTerminalNoise(raw: string): string;
/**
 * Locate an executable on PATH using the system `which`/`where` commands.
 * Returns an absolute path or null. We never guess paths — if the binary
 * moved, callers should re-detect.
 */
declare function whichBinary(binary: string): Promise<string | null>;
interface VersionProbeOptions {
    /** Absolute path of the binary to probe. */
    binary: string;
    /** Args passed to print the version (e.g. ['--version']). */
    args?: string[];
    /** ms to wait before giving up. Default 5s. */
    timeoutMs?: number;
}
interface VersionProbeResult {
    ok: boolean;
    /** Trimmed first non-empty line of stdout/stderr, e.g. "1.2.3" or "claude-code 1.2.3". */
    raw?: string;
    /** Parsed semver-like string when one was detected. */
    version?: string;
    /** Process exit code (null if killed). */
    exitCode: number | null;
}
/**
 * Spawn `<binary> <args>` and capture stdout/stderr to detect the version.
 */
declare function probeVersion(opts: VersionProbeOptions): Promise<VersionProbeResult>;
type AuthProbeFields = Pick<DetectionResult, 'authStatus' | 'authMethod' | 'subscriptionTier' | 'loginExpiresAt' | 'authDetail' | 'accountEmail' | 'openCodeProviders'>;
/**
 * Zero-token Claude Code subscription auth check (`claude auth status --json`).
 */
declare function parseClaudeAuthOutput(raw: string): AuthProbeFields;
declare function probeClaudeAuth(binary: string): Promise<AuthProbeFields>;
/**
 * Zero-token Antigravity CLI subscription auth check (`agy login --status`).
 */
declare function parseAntigravityAuthOutput(raw: string, exitCode: number | null): AuthProbeFields;
declare function probeAntigravityAuth(binary: string): Promise<AuthProbeFields>;
declare function probeAntigravityUsage(binary: string): Promise<Record<string, unknown> | string | null>;
/**
 * Zero-token Codex CLI subscription auth check (`codex login status`).
 */
declare function parseCodexAuthOutput(raw: string): AuthProbeFields;
declare function probeCodexAuth(binary: string): Promise<AuthProbeFields>;
/**
 * Parses `opencode auth list` rows.
 * Note: OpenCode Go (`opencode-go/*`) is OpenCode's flat-rate subscription plan,
 * even though `opencode auth list` prints `"API key"` in its credential column.
 */
declare function parseOpenCodeAuthOutput(raw: string): AuthProbeFields;
declare function probeOpenCodeAuth(binary: string): Promise<AuthProbeFields>;
/**
 * Verifies that a configured OpenCode `<provider>/<model>` string resolves to a
 * subscription/OAuth integration (such as `opencode-go/*`, `github-copilot/*`, or
 * OAuth-backed `openai/*`) rather than a pay-per-token stored API key.
 */
declare function verifyOpenCodeModelSubscription(detection: DetectionResult, modelId: string | undefined): {
    allowed: boolean;
    reason: string;
};
/**
 * Compare two semver-like strings. Treats missing components as 0. Returns
 * -1 if a < b, 0 if equal, 1 if a > b. Prerelease tags are stripped.
 */
declare function compareSemver(a: string, b: string): number;
declare function isVersionAtLeast(actual: string | undefined, minimum: string): boolean;

interface SpawnOptions {
    binary: string;
    args: string[];
    cwd: string;
    env?: Record<string, string>;
    /** Caller signal that should terminate the subprocess. */
    signal?: AbortSignal;
    /**
     * Absolute timeout in ms. After this we kill regardless of caller signal.
     * Defaults to 10 minutes.
     */
    timeoutMs?: number;
    /**
     * Termination ladder. Default: SIGINT → 2000ms → SIGTERM → 2000ms → SIGKILL.
     * Each step's `delayMs` is the time we wait for the process to exit before
     * sending the next signal.
     */
    terminationLadder?: TerminationStep[];
}
interface TerminationStep {
    signal: NodeJS.Signals;
    delayMs: number;
}
declare const DEFAULT_TERMINATION_LADDER: TerminationStep[];
type StreamSink = (chunk: string) => void;
interface ProcessExit {
    code: number | null;
    signal: NodeJS.Signals | null;
    /** True when the wall-clock guard (`timeoutMs`) started the termination ladder. */
    timedOut: boolean;
}
interface ManagedProcess {
    /** Resolves with the child's exit code (or null if signal-killed). */
    exit: Promise<ProcessExit>;
    /** Best-effort: explicitly trigger the termination ladder. */
    cancel(): Promise<void>;
    /** Underlying handle, for advanced use cases (e.g. stdin writes). */
    child: ChildProcessWithoutNullStreams;
}
interface SpawnHandlers {
    onStdoutLine?: StreamSink;
    onStderrLine?: StreamSink;
    onSpawnError?: (err: Error) => void;
}
/**
 * Manages concurrent CLI subprocesses: sanitized environment allowlist (L2),
 * POSIX process-group isolation + `-pgid` termination ladder (L6), line-buffered
 * stream parsing, and independent per-run cancellation handles.
 */
declare class ProcessManager extends EventEmitter {
    private readonly active;
    spawn(opts: SpawnOptions, handlers?: SpawnHandlers): ManagedProcess;
    /**
     * Cancel every active subprocess managed by this instance.
     */
    cancelCurrent(): Promise<void>;
    cancelAll(): Promise<void>;
    hasActive(): boolean;
    activeCount(): number;
}

declare function buildAntigravityArgs(req: CliRunRequest, promptFile: string): string[];
declare class AntigravityProvider implements CliAgentProvider {
    readonly id: "antigravity";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "1.0.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    startRun(req: CliRunRequest): ManagedCliRun;
    run(req: CliRunRequest): Promise<CliRunResult>;
    private executeOnce;
    cancel(): Promise<void>;
}

declare function prepareClaudeJsonSchema(rawSchema: Record<string, any>): Record<string, any>;
declare function buildClaudeArgs(req: CliRunRequest, opts?: {
    permissionModeOverride?: string;
}): string[];
declare class ClaudeCodeProvider implements CliAgentProvider {
    readonly id: "claude-code";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "1.0.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    startRun(req: CliRunRequest): ManagedCliRun;
    run(req: CliRunRequest): Promise<CliRunResult>;
    private executeOnce;
    cancel(): Promise<void>;
}
interface ClaudeJsonOutput {
    structuredOutput?: any;
    rawResultText?: string;
    costUsd?: number;
    tokensIn?: number;
    tokensOut?: number;
    error?: CliRunError;
    sessionId?: string;
    reportedModel?: string;
}
declare function classifyClaudeResultError(json: Record<string, any>): CliRunError;
declare function parseClaudeJsonOutput(rawStdout: string): ClaudeJsonOutput;

declare function prepareCodexJsonSchema(schema: unknown): unknown;
/**
 * Maps a `CliRunRequest` onto `codex exec` arguments.
 * Defaults to `mode: 'read-only'` (`--sandbox read-only --ephemeral`) in v0.3.
 */
declare function buildCodexArgs(req: CliRunRequest, files: {
    schemaFile?: string;
    lastMessageFile: string;
}): string[];
declare class CodexProvider implements CliAgentProvider {
    readonly id: "codex";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "0.40.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    startRun(req: CliRunRequest): ManagedCliRun;
    run(req: CliRunRequest): Promise<CliRunResult>;
    private executeOnce;
    cancel(): Promise<void>;
}

interface FakeToolCall {
    id?: string;
    tool: string;
    input: unknown;
}
interface FakeStep {
    match?: {
        model?: string;
        promptIncludes?: string;
    };
    /** Output the "agent" returns (an object for JSON mode, or a string). */
    output?: unknown;
    /** Optional explicit text override (defaults to string output or stringified JSON). */
    text?: string;
    /** Optional simulated reported model ID (to test L7 family verification). */
    reportedModel?: string;
    /** Optional simulated tool-call events (to test blindness read audits). */
    toolCalls?: FakeToolCall[];
    /**
     * Files the "agent" writes into the request's cwd before answering, as
     * `relative path → content`. Blocked when `req.mode` is `'read-only'`.
     */
    writeFiles?: Record<string, string>;
    /** A provider failure instead of an answer. */
    error?: CliRunError;
    exitCode?: number;
    tokensIn?: number;
    tokensOut?: number;
    sessionId?: string;
    /** Answer every matching call instead of only the first one. */
    repeat?: boolean;
    /** Reported duration; defaults to 1 ms. */
    durationMs?: number;
    /** Real async delay before resolving (useful for concurrency/lock tests). */
    delayMs?: number;
}
interface FakeScript {
    steps: FakeStep[];
}
interface FakeCall {
    cwd: string;
    model?: string;
    effort?: string;
    mode: CliExecutionMode;
    prompt: string;
    resumeSessionId?: string;
}
declare class FakeProvider implements CliAgentProvider {
    readonly id: CliProviderId;
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "0.0.0";
    readonly calls: FakeCall[];
    private readonly steps;
    private readonly used;
    constructor(script?: FakeScript | FakeStep[] | string);
    detect(): Promise<DetectionResult>;
    startRun(req: CliRunRequest): ManagedCliRun;
    run(req: CliRunRequest): Promise<CliRunResult>;
    private executeOnce;
    cancel(): Promise<void>;
}

/**
 * Builds an isolated OpenCode V2 configuration object written to
 * `<perRunTmp>/xdg-config/opencode/opencode.json` (`XDG_CONFIG_HOME`).
 *
 * Verified against OpenCode v2.5.1 (`opencode debug agents --standalone` and
 * `opencode debug paths`):
 * - `XDG_CONFIG_HOME` overrides `~/.config/opencode` while preserving
 *   credentials stored in `XDG_DATA_HOME` (`~/.local/share/opencode`).
 * - Replaces `.env: ask` with `deny` so headless runs never hang waiting for a prompt.
 * - In `read-only` mode, denies `edit`, `write`, `patch`, `shell`, `bash`,
 *   `webfetch`, `websearch`, `browser`, `question`, and disables external MCP servers.
 */
declare function buildOpenCodeIsolatedConfig(mode: CliExecutionMode): Record<string, unknown>;
declare function buildOpenCodeArgs(req: CliRunRequest): string[];
declare class OpenCodeProvider implements CliAgentProvider {
    readonly id: "opencode";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "0.1.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    startRun(req: CliRunRequest): ManagedCliRun;
    run(req: CliRunRequest): Promise<CliRunResult>;
    private executeOnce;
    cancel(): Promise<void>;
}

interface ParseOutcome$1 {
    events: CliEvent[];
    /** True when the line wasn't valid JSON at all. */
    unparseable?: boolean;
    /** True when the line was valid JSON but carried an unhandled event structure. */
    unknownType?: boolean;
}
interface AntigravityParseContext {
    toolNames: Map<string, string>;
    conversationId?: string;
    reportedModel?: string;
    finalText?: string;
    structuredOutput?: unknown;
    deltaTexts: string[];
    error?: CliRunError;
}
declare function createAntigravityParseContext(): AntigravityParseContext;
declare function classifyAntigravityError(message: string): CliRunError;
declare function parseAntigravityStreamJsonLine(line: string, ctx?: AntigravityParseContext): ParseOutcome$1;

interface ParseOutcome {
    events: CliEvent[];
    /** True when the line wasn't valid JSON at all. Caller may fall back to raw text mode. */
    unparseable?: boolean;
    /**
     * True when the line *was* valid JSON but carried a `type` we don't model.
     */
    unknownType?: boolean;
}
interface StreamParseContext {
    toolNames: Map<string, string>;
    sessionId?: string;
    reportedModel?: string;
    finalText?: string;
    structuredOutput?: unknown;
    assistantChunks: string[];
    error?: CliRunError;
}
declare function createStreamParseContext(): StreamParseContext;
declare function classifyClaudeStreamError(subtype: unknown, message: string, apiStatus?: number): AgentErrorCode;
declare function parseClaudeStreamJsonLine(line: string, ctx?: StreamParseContext): ParseOutcome;

declare function classifyOpenCodeError(message: string): CliRunError;
declare function parseOpenCodeLine(line: string): CliEvent[];
interface OpenCodeJsonContext {
    /** Assistant text chunks, in order; join to recover the answer. */
    texts: string[];
    tokensIn: number;
    tokensOut: number;
    costUsd: number;
    sessionId?: string;
    reportedModel?: string;
    error?: CliRunError;
}
declare function createOpenCodeJsonContext(): OpenCodeJsonContext;
declare function parseOpenCodeJsonLine(line: string, ctx: OpenCodeJsonContext): CliEvent[];

interface CodexParseContext {
    threadId?: string;
    reportedModel?: string;
    lastMessage?: string;
    tokensIn: number;
    tokensOut: number;
    error?: CliRunError;
}
declare function createCodexParseContext(): CodexParseContext;
declare function classifyCodexError(message: string): CliRunError;
interface CodexLineResult {
    events: CliEvent[];
    unparseable?: boolean;
}
declare function parseCodexLine(line: string, ctx: CodexParseContext): CodexLineResult;

export { AntigravityProvider, CLI_PROVIDER_IDS, ClaudeCodeProvider, CliAgentRegistry, CodexProvider, DEFAULT_PROVIDER_CONCURRENCY, DEFAULT_TERMINATION_LADDER, FakeProvider, OpenCodeProvider, ProcessManager, ProviderLockManager, RunQueue, buildAntigravityArgs, buildClaudeArgs, buildCodexArgs, buildOpenCodeArgs, buildOpenCodeIsolatedConfig, buildSanitizedChildEnv, buildSchemaRepairPrompt, classifyAntigravityError, classifyClaudeResultError, classifyClaudeStreamError, classifyCodexError, classifyOpenCodeError, compareSemver, createAntigravityParseContext, createCodexParseContext, createOpenCodeJsonContext, createStreamParseContext, evaluateStructuredResult, extractJsonCandidate, getProcessStartTime, inferModelFamily, isAllowedEnvKey, isProcessOwnerAlive, isVersionAtLeast, parseAntigravityAuthOutput, parseAntigravityStreamJsonLine, parseClaudeAuthOutput, parseClaudeJsonOutput, parseClaudeStreamJsonLine, parseCodexAuthOutput, parseCodexLine, parseOpenCodeAuthOutput, parseOpenCodeJsonLine, parseOpenCodeLine, prepareClaudeJsonSchema, prepareCodexJsonSchema, probeAntigravityAuth, probeAntigravityUsage, probeClaudeAuth, probeCodexAuth, probeOpenCodeAuth, probeVersion, resolveModelMetadata, runWithSchemaValidationAndRepair, stripTerminalNoise, validateAgainstJsonSchema, verifyOpenCodeModelSubscription, whichBinary };
export type { AcquiredProviderLease, AgentErrorCode, AgentEvent, AntigravityParseContext, AuthProbeFields, CliAgentProvider, CliAuthMethod, CliCapabilities, CliEffort, CliEvent, CliExecutionMode, CliModelFamily, CliProviderId, CliRunError, CliRunRequest, CliRunResult, CodexParseContext, CooldownRecord, DetectionResult, FakeCall, FakeScript, FakeStep, FakeToolCall, LockOwnerRecord, ManagedCliRun, ManagedProcess, McpJsonFile, McpServerConfig, OpenCodeAuthEntry, OpenCodeJsonContext, ProcessExit, ProviderConcurrencyLimits, ProviderId, ProviderLockManagerOptions, ProviderStatus, ResolvedModelInfo, RunQueueOptions, SpawnOptions, StreamParseContext, StructuredValidationOutcome, TerminationStep, VersionProbeResult };
