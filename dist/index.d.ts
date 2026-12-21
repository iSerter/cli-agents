import { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';

type ProviderId = 'claude-code' | 'gemini-cli' | 'opencode' | 'antigravity' | 'codex' | 'fake';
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
    reason?: 'not-installed' | 'not-authenticated' | 'version-mismatch' | 'ready';
    version?: string;
    detail?: string;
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

type CliProviderId = Extract<ProviderId, 'antigravity' | 'claude-code' | 'codex' | 'fake' | 'gemini-cli' | 'opencode'>;
/** Every CLI provider id, in a stable order (detection, doctor, validation). */
declare const CLI_PROVIDER_IDS: readonly CliProviderId[];
/**
 * Provider-neutral reasoning effort. Each provider maps it onto its own CLI
 * flag, or ignores it when the CLI has none.
 */
type CliEffort = 'low' | 'medium' | 'high';
type CliEvent = AgentEvent;
interface DetectionResult {
    installed: boolean;
    version?: string;
    binaryPath?: string;
    authStatus: 'ok' | 'missing' | 'unknown';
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
     * Maximum wall-clock duration in ms before we forcibly terminate. Default
     * 10 minutes. Always wins against the model's own timeouts.
     */
    timeoutMs?: number;
    /** Output mode: stream-json (default) or single JSON result with structured data. */
    outputMode?: 'stream-json' | 'json';
    /** JSON Schema object for structured output. */
    jsonSchema?: Record<string, any>;
    /** Restrict CLI to specific tools (e.g. Read, Grep, Glob). */
    allowedTools?: string[];
    /** Bypass tool permission checks. Default false (restricted/safe). */
    dangerousSkipPermissions?: boolean;
    /**
     * Continue an earlier session (Claude Code `--resume`), so a follow-up turn
     * keeps everything the agent already read instead of starting over.
     */
    resumeSessionId?: string;
}
interface CliRunResult {
    exitCode: number;
    durationMs: number;
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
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
}
interface CliRunError {
    code: AgentErrorCode;
    message: string;
    /** Upstream API status, when the provider reports one (429 for a usage limit). */
    status?: number;
}
interface CliAgentProvider {
    readonly id: CliProviderId;
    readonly capabilities: CliCapabilities;
    readonly minimumVersion: string;
    detect(): Promise<DetectionResult>;
    run(opts: CliRunRequest): Promise<CliRunResult>;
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
 * Resilient — many CLIs print to stderr, some take time to boot.
 */
declare function probeVersion(opts: VersionProbeOptions): Promise<VersionProbeResult>;
/**
 * Compare two semver-like strings. Treats missing components as 0. Returns
 * -1 if a < b, 0 if equal, 1 if a > b. Prerelease tags are stripped — for
 * our use case "older than min" is sufficient resolution.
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
 * Manages one long-running CLI subprocess: line-buffered stream parsing,
 * abort signal propagation, and a graceful termination ladder so cancel
 * never leaves a zombie behind.
 *
 * Caller is responsible for translating stream chunks → AgentEvents.
 */
declare class ProcessManager extends EventEmitter {
    private current;
    spawn(opts: SpawnOptions, handlers?: SpawnHandlers): ManagedProcess;
    /**
     * Cancel the most recently spawned subprocess, if it's still running.
     */
    cancelCurrent(): Promise<void>;
    hasActive(): boolean;
}

declare class AntigravityProvider implements CliAgentProvider {
    readonly id: "antigravity";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "1.0.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    run(req: CliRunRequest): Promise<CliRunResult>;
    cancel(): Promise<void>;
}

declare class ClaudeCodeProvider implements CliAgentProvider {
    readonly id: "claude-code";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "1.0.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    run(req: CliRunRequest): Promise<CliRunResult>;
    cancel(): Promise<void>;
}

/**
 * `--output-schema` goes through OpenAI structured outputs, which rejects an
 * object schema that leaves `additionalProperties` open. Close every object
 * that does not say otherwise.
 */
declare function prepareCodexJsonSchema(schema: unknown): unknown;
/** Maps a `CliRunRequest` onto `codex exec` arguments. The prompt goes on stdin (`-`). */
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
    run(req: CliRunRequest): Promise<CliRunResult>;
    cancel(): Promise<void>;
}

/**
 * One scripted answer. `match` picks the step by the request's model, so one
 * fake can stand in for several entries of a fallback chain; a step without
 * `match` answers whatever call reaches it.
 */
interface FakeStep {
    /**
     * Which calls the step answers: a model, and/or text the rendered prompt
     * must contain (several calls to one model in one stage, e.g. one per
     * item, each get their own step whatever order they run in).
     */
    match?: {
        model?: string;
        promptIncludes?: string;
    };
    /** Output the "agent" returns (an object for JSON mode, or a string). */
    output?: unknown;
    /**
     * Files the "agent" writes into the request's cwd before answering, as
     * `relative path → content`. The fake provider is agentic stages' test
     * double; absolute paths and `..` are rejected so tests stay in the sandbox.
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
}
interface FakeScript {
    steps: FakeStep[];
}
interface FakeCall {
    model?: string;
    effort?: string;
    prompt: string;
    resumeSessionId?: string;
}
/**
 * A provider that never spawns anything: it replays scripted steps, either
 * inline or from a fixture JSON file (`{ "steps": [...] }`). Each call takes
 * the first unused step whose `match` fits the request. A call with nothing
 * left to replay fails like a crashed CLI.
 */
declare class FakeProvider implements CliAgentProvider {
    readonly id: CliProviderId;
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "0.0.0";
    readonly calls: FakeCall[];
    private readonly steps;
    private readonly used;
    constructor(script?: FakeScript | FakeStep[] | string);
    detect(): Promise<DetectionResult>;
    run(req: CliRunRequest): Promise<CliRunResult>;
    cancel(): Promise<void>;
}

declare class GeminiCliProvider implements CliAgentProvider {
    readonly id: "gemini-cli";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "0.1.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    run(req: CliRunRequest): Promise<CliRunResult>;
    cancel(): Promise<void>;
}

declare class OpenCodeProvider implements CliAgentProvider {
    readonly id: "opencode";
    readonly capabilities: CliCapabilities;
    readonly minimumVersion = "0.1.0";
    private readonly procs;
    detect(): Promise<DetectionResult>;
    run(req: CliRunRequest): Promise<CliRunResult>;
    cancel(): Promise<void>;
}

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
     * by callers (a settings screen, a default-provider picker).
     */
    getProviderStatuses(opts?: {
        force?: boolean;
    }): Promise<ProviderStatus[]>;
    invalidateCache(id?: CliProviderId): void;
    /**
     * Cancel any active subprocess across every provider — call on shutdown.
     */
    cancelAll(): Promise<void>;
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
}
declare function createAntigravityParseContext(): AntigravityParseContext;
/**
 * Parse an NDJSON line emitted by Antigravity CLI (`agy -p ... --output-format stream-json`).
 *
 * Antigravity CLI emits structured event envelopes such as:
 * - `{"event":"init", ...}`
 * - `{"event":"step_update", "step_update": {"step_type":"tool"|"agent_response"|"thinking"|"user_input", "state":"ACTIVE"|"DONE", ...}}`
 * - `{"event":"result", "result": {"status":"SUCCESS"|"ERROR", "response":"...", "usage":{...}}}`
 */
declare function parseAntigravityStreamJsonLine(line: string, ctx?: AntigravityParseContext): ParseOutcome$1;

/**
 * Claude Code's `--output-format stream-json --verbose` emits one JSON object
 * per line. The real schema wraps model turns in Anthropic message envelopes:
 *
 *   {"type":"system","subtype":"init",...}
 *   {"type":"assistant","message":{"role":"assistant","content":[
 *      {"type":"text","text":"..."},{"type":"tool_use","id":"toolu_…","name":"Bash","input":{…}}]}}
 *   {"type":"user","message":{"role":"user","content":[
 *      {"type":"tool_result","tool_use_id":"toolu_…","content":"…","is_error":true}]}}
 *   {"type":"rate_limit_event",...}
 *   {"type":"result","subtype":"success","result":"<final answer>","total_cost_usd":…,"usage":{…}}
 *
 * Only the `result` line carries the finished answer — the `assistant` lines
 * are intermediate turns and the `user` lines are tool-result echoes. Both are
 * useful to *show* in the activity feed but must never be concatenated into a
 * stage artifact, which is why the final message is tagged `final: true`.
 *
 * Reference: https://docs.claude.com/en/docs/claude-code (stream-json
 * output format section).
 */
interface ParseOutcome {
    events: CliEvent[];
    /** True when the line wasn't valid JSON at all. Caller may fall back to raw text mode. */
    unparseable?: boolean;
    /**
     * True when the line *was* valid JSON but carried a `type` we don't model.
     * Distinct from `unparseable`: schema drift is safe to ignore, whereas
     * non-JSON means the CLI isn't speaking stream-json and raw text is all we get.
     */
    unknownType?: boolean;
}
/**
 * Per-run state. Tool results arrive in a later line than the tool call, and
 * only carry `tool_use_id`, so we remember the id→name mapping to label them.
 * Create one per subprocess run; omit it and tool results are labelled `unknown`.
 */
interface StreamParseContext {
    toolNames: Map<string, string>;
}
declare function parseClaudeStreamJsonLine(line: string, ctx?: StreamParseContext): ParseOutcome;

/**
 * Gemini CLI streams human-readable text with occasional structured prefixes
 * for tool calls and errors. We parse the well-known prefixes and treat
 * everything else as assistant message text.
 *
 * Loose by design — Gemini CLI's exact output format varies by version.
 * Parse errors are non-fatal: unrecognised lines surface as raw assistant
 * messages so the user can still see what the agent did.
 */
declare function parseGeminiLine(line: string): CliEvent[];
declare function classifyGeminiError(message: string, status?: number): CliRunError;
interface GeminiJsonOutput {
    /** The model's final answer text (itself usually schema JSON). */
    response?: string;
    tokensIn?: number;
    tokensOut?: number;
    error?: CliRunError;
    sessionId?: string;
}
/**
 * Reads `gemini --output-format json` stdout: a single object with the
 * model's `response`, per-model token `stats`, an `error` object on failure
 * and a `session_id`. Never throws — unparseable output yields `{}` and the
 * caller reports "no output".
 */
declare function parseGeminiJsonOutput(rawStdout: string): GeminiJsonOutput;

/**
 * OpenCode emits a mix of structured JSON events (`{"event":"...", ...}`)
 * and plain text. We try JSON first; if that fails the line falls through
 * to text. The structured events we know about: `assistant`, `tool_call`,
 * `tool_result`, `error`, `usage`. Anything else becomes a plain assistant
 * message.
 */
declare function parseOpenCodeLine(line: string): CliEvent[];
/**
 * State gathered from `opencode run --format json` while it runs. The CLI
 * prints one JSON object per line (JSONL):
 *
 *   {"type":"step_start",…,"part":{"type":"step-start"}}
 *   {"type":"text",…,"part":{"type":"text","text":"…"}}
 *   {"type":"tool_use",…,"part":{"id":"…","tool":"read","state":{…}}}
 *   {"type":"step_finish",…,"part":{"type":"step-finish","reason":"stop","tokens":{…},"cost":…}}
 *   {"type":"error",…,"error":{…}}
 */
interface OpenCodeJsonContext {
    /** Assistant text chunks, in order; join to recover the answer. */
    texts: string[];
    tokensIn: number;
    tokensOut: number;
    costUsd: number;
    sessionId?: string;
    error?: CliRunError;
}
declare function createOpenCodeJsonContext(): OpenCodeJsonContext;
declare function classifyOpenCodeError(message: string): CliRunError;
/**
 * Parses one `opencode run --format json` NDJSON line, accumulating answer
 * text, usage, session id and errors in `ctx`. Lines that are not opencode
 * JSON events fall back to {@link parseOpenCodeLine}; non-JSON lines surface
 * as plain assistant text so nothing is silently dropped.
 */
declare function parseOpenCodeJsonLine(line: string, ctx: OpenCodeJsonContext): CliEvent[];

/**
 * State gathered from `codex exec --json` while it runs. The CLI prints one
 * JSON object per line:
 *
 *   {"type":"thread.started","thread_id":"…"}
 *   {"type":"turn.started"}
 *   {"type":"item.completed","item":{"type":"agent_message","text":"…"}}
 *   {"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}
 *   {"type":"error","message":"…"} / {"type":"turn.failed","error":{"message":"…"}}
 */
interface CodexParseContext {
    threadId?: string;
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

export { AntigravityProvider, CLI_PROVIDER_IDS, ClaudeCodeProvider, CliAgentRegistry, CodexProvider, DEFAULT_TERMINATION_LADDER, FakeProvider, GeminiCliProvider, OpenCodeProvider, ProcessManager, buildCodexArgs, classifyCodexError, classifyGeminiError, classifyOpenCodeError, compareSemver, createAntigravityParseContext, createCodexParseContext, createOpenCodeJsonContext, extractJsonCandidate, isVersionAtLeast, parseAntigravityStreamJsonLine, parseClaudeStreamJsonLine, parseCodexLine, parseGeminiJsonOutput, parseGeminiLine, parseOpenCodeJsonLine, parseOpenCodeLine, prepareCodexJsonSchema, probeVersion, whichBinary };
export type { AntigravityParseContext, CliAgentProvider, CliCapabilities, CliEffort, CliEvent, CliProviderId, CliRunError, CliRunRequest, CliRunResult, CodexParseContext, DetectionResult, FakeCall, FakeScript, FakeStep, GeminiJsonOutput, ManagedProcess, OpenCodeJsonContext, ProcessExit, SpawnOptions, TerminationStep, VersionProbeResult };
