// src/common/types.ts
var CLI_PROVIDER_IDS = [
  "antigravity",
  "claude-code",
  "codex",
  "fake",
  "gemini-cli",
  "opencode"
];

// src/common/json-extract.ts
var ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
function tryParse(text) {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}
function jsonSpans(text) {
  const spans = [];
  const pairs = { "{": "}", "[": "]" };
  let i = 0;
  while (i < text.length) {
    const open = text[i];
    if (open !== "{" && open !== "[") {
      i++;
      continue;
    }
    const close = pairs[open];
    let depth = 0;
    let inString = false;
    let escaped = false;
    let j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) break;
      }
    }
    spans.push(text.slice(i, j + 1));
    i = Math.max(j + 1, i + 1);
  }
  return spans.sort((a, b) => b.length - a.length);
}
function closeUnbalancedSpan(span) {
  let out = "";
  const open = [];
  let inString = false;
  let escaped = false;
  for (const c of span) {
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "{" || c === "[") {
      open.push(c);
      out += c;
      continue;
    }
    if (c === "}" || c === "]") {
      if (open.length === 0) continue;
      const matching = (c === "}" ? "{" : "[") === open[open.length - 1];
      const closed = open.pop();
      out += matching ? c : closed === "{" ? "}" : "]";
      continue;
    }
    out += c;
  }
  if (inString) return void 0;
  for (let k = open.length - 1; k >= 0; k--) out += open[k] === "{" ? "}" : "]";
  const parsed = tryParse(out);
  return parsed.ok ? parsed.value : void 0;
}
function extractJsonCandidate(text) {
  if (!text || !text.trim()) return void 0;
  const clean = text.replace(ANSI_ESCAPE, "");
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(clean);
  const sources = fenced && fenced[1] ? [fenced[1], clean] : [clean];
  for (const src of sources) {
    const direct = tryParse(src);
    if (direct.ok) return direct.value;
    const spans = jsonSpans(src);
    for (const span of spans) {
      const parsed = tryParse(span);
      if (parsed.ok) return parsed.value;
    }
    for (const span of spans) {
      const repaired = closeUnbalancedSpan(span);
      if (repaired !== void 0) return repaired;
    }
  }
  return void 0;
}

// src/main/detection.ts
import { spawn } from "child_process";
import { existsSync } from "fs";
async function whichBinary(binary) {
  const isWindows = process.platform === "win32";
  const cmd = isWindows ? "where" : "which";
  return new Promise((resolve) => {
    const proc = spawn(cmd, [binary], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
      }
      resolve(null);
    }, 5e3);
    proc.stdout.on("data", (d) => {
      out += d.toString("utf-8");
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const first = lines[0];
      if (!first) {
        resolve(null);
        return;
      }
      if (!existsSync(first)) {
        resolve(null);
        return;
      }
      resolve(first);
    });
  });
}
async function probeVersion(opts) {
  const timeoutMs = opts.timeoutMs ?? 5e3;
  return new Promise((resolve) => {
    const proc = spawn(opts.binary, opts.args ?? ["--version"], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => {
      stdout += d.toString("utf-8");
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf-8");
    });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
      }
    }, timeoutMs);
    proc.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const combined = (stdout + "\n" + stderr).trim();
      const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
      const version = firstLine ? extractSemver(firstLine) : void 0;
      resolve({
        ok: code === 0 || !!version,
        raw: firstLine,
        version,
        exitCode: code
      });
    });
  });
}
function extractSemver(s) {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(s);
  return m?.[1];
}
function compareSemver(a, b) {
  const parse = (s) => {
    const core = s.split(/[-+]/)[0];
    return core.split(".").map((part) => {
      const n = parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
  };
  const aP = parse(a);
  const bP = parse(b);
  const len = Math.max(aP.length, bP.length);
  for (let i = 0; i < len; i++) {
    const x = aP[i] ?? 0;
    const y = bP[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function isVersionAtLeast(actual, minimum) {
  if (!actual) return false;
  return compareSemver(actual, minimum) >= 0;
}

// src/main/processManager.ts
import { spawn as spawn2 } from "child_process";
import { EventEmitter } from "events";
var DEFAULT_TERMINATION_LADDER = [
  { signal: "SIGINT", delayMs: 2e3 },
  { signal: "SIGTERM", delayMs: 2e3 },
  { signal: "SIGKILL", delayMs: 0 }
];
var ProcessManager = class extends EventEmitter {
  current = null;
  spawn(opts, handlers = {}) {
    const env = { ...process.env, PWD: opts.cwd, ...opts.env ?? {} };
    const child = spawn2(opts.binary, opts.args, {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const lineSink = (sink) => {
      let buf = "";
      return (chunk) => {
        buf += chunk.toString("utf-8");
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line.length === 0) continue;
          try {
            sink?.(line);
          } catch (err) {
            this.emit("handler-error", err);
          }
        }
      };
    };
    child.stdout.on("data", lineSink(handlers.onStdoutLine));
    child.stderr.on("data", lineSink(handlers.onStderrLine));
    if (handlers.onSpawnError) child.on("error", handlers.onSpawnError);
    const ladder = opts.terminationLadder ?? DEFAULT_TERMINATION_LADDER;
    let timedOut = false;
    const exitPromise = new Promise((resolve) => {
      child.on("close", (code, signal) => {
        resolve({ code, signal, timedOut });
      });
    });
    let cancelling = null;
    const cancel = async () => {
      if (cancelling) return cancelling;
      cancelling = (async () => {
        for (const step of ladder) {
          if (child.exitCode !== null || child.signalCode !== null) return;
          try {
            child.kill(step.signal);
          } catch {
          }
          if (step.delayMs > 0) {
            await waitForExitOrTimeout(child, step.delayMs);
          }
        }
      })();
      return cancelling;
    };
    const sig = opts.signal;
    if (sig) {
      if (sig.aborted) void cancel();
      else sig.addEventListener("abort", () => void cancel(), { once: true });
    }
    const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1e3;
    const timer = setTimeout(() => {
      timedOut = true;
      void cancel();
    }, timeoutMs);
    void exitPromise.then(() => clearTimeout(timer));
    const managed = { exit: exitPromise, cancel, child };
    this.current = managed;
    void exitPromise.then(() => {
      if (this.current === managed) this.current = null;
    });
    return managed;
  }
  /**
   * Cancel the most recently spawned subprocess, if it's still running.
   */
  async cancelCurrent() {
    if (this.current) await this.current.cancel();
  }
  hasActive() {
    return this.current !== null;
  }
};
function waitForExitOrTimeout(child, ms) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const t = setTimeout(resolve, ms);
    child.once("close", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

// src/main/providers/antigravity.ts
import { randomUUID } from "crypto";
import { unlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

// src/main/streamParsers/antigravity-events.ts
function createAntigravityParseContext() {
  return { toolNames: /* @__PURE__ */ new Map() };
}
var _counter = 0;
function generateId() {
  _counter = (_counter + 1) % 1e6;
  return `agy-${Date.now()}-${_counter}`;
}
function numOrUndef(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : void 0;
}
function parseAntigravityStreamJsonLine(line, ctx) {
  const trimmed = line.trim();
  if (!trimmed) return { events: [] };
  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return { events: [], unparseable: true };
  }
  if (!payload || typeof payload !== "object") {
    return { events: [], unparseable: true };
  }
  const obj = payload;
  if (typeof obj.error === "string") {
    return {
      events: [
        {
          kind: "error",
          code: "unknown",
          message: obj.error,
          recoverable: false
        }
      ]
    };
  }
  const eventType = typeof obj.event === "string" ? obj.event : "";
  switch (eventType) {
    case "init": {
      return { events: [] };
    }
    case "step_update": {
      const stepUpdate = obj.step_update;
      if (!stepUpdate || typeof stepUpdate !== "object") {
        return { events: [] };
      }
      const stepType = typeof stepUpdate.step_type === "string" ? stepUpdate.step_type : "";
      const state = typeof stepUpdate.state === "string" ? stepUpdate.state : "";
      const conversationId = String(stepUpdate.conversation_id ?? "");
      const stepIndex = stepUpdate.step_index ?? generateId();
      const stepKey = `${conversationId}:${stepIndex}`;
      const events = [];
      if (stepType === "tool") {
        const toolInfo = stepUpdate.tool_info ?? {};
        const toolName = String(
          stepUpdate.tool_name ?? toolInfo.name ?? toolInfo.tool ?? "unknown"
        );
        if (state === "ACTIVE") {
          ctx?.toolNames.set(stepKey, toolName);
          const input = toolInfo.parameters ?? toolInfo.input ?? toolInfo.arguments ?? {};
          events.push({
            kind: "tool-call",
            id: stepKey,
            tool: toolName,
            input
          });
        } else if (state === "DONE") {
          const resolvedName = ctx?.toolNames.get(stepKey) ?? toolName;
          const output = toolInfo.output ?? toolInfo.result ?? null;
          const isError = toolInfo.is_error === true || stepUpdate.is_error === true;
          events.push({
            kind: "tool-result",
            id: stepKey,
            tool: resolvedName,
            output,
            ok: !isError
          });
        }
      } else if (stepType === "agent_response" || stepType === "assistant") {
        const textDelta = typeof stepUpdate.text_delta === "string" ? stepUpdate.text_delta : typeof stepUpdate.text === "string" ? stepUpdate.text : "";
        if (textDelta) {
          events.push({
            kind: "message",
            role: "assistant",
            text: textDelta,
            markdown: true
          });
        }
        const usage = stepUpdate.usage;
        if (usage) {
          const tokensIn = numOrUndef(usage.input_tokens);
          const tokensOut = numOrUndef(usage.output_tokens);
          if (tokensIn || tokensOut) {
            events.push({
              kind: "cost",
              tokensIn,
              tokensOut
            });
          }
        }
      } else if (stepType === "thinking") {
        const thinkingText = typeof stepUpdate.text === "string" ? stepUpdate.text : typeof stepUpdate.thinking === "string" ? stepUpdate.thinking : "";
        if (thinkingText) {
          events.push({
            kind: "thinking",
            text: thinkingText
          });
        }
      } else if (stepType === "user_input") {
        return { events: [] };
      }
      return { events };
    }
    case "result": {
      const result = obj.result;
      if (!result || typeof result !== "object") {
        return { events: [] };
      }
      const events = [];
      const status = typeof result.status === "string" ? result.status : "";
      const responseText = typeof result.response === "string" ? result.response : typeof result.text === "string" ? result.text : "";
      if (responseText) {
        events.push({
          kind: "message",
          role: "assistant",
          text: responseText,
          markdown: true,
          final: true
        });
      }
      if (status && status !== "SUCCESS") {
        const errorMsg = typeof result.error_message === "string" ? result.error_message : typeof result.error === "string" ? result.error : responseText || `Antigravity run completed with status: ${status}`;
        events.push({
          kind: "error",
          code: "unknown",
          message: errorMsg,
          recoverable: false
        });
      }
      const usage = result.usage;
      if (usage) {
        const tokensIn = numOrUndef(usage.input_tokens);
        const tokensOut = numOrUndef(usage.output_tokens);
        if (tokensIn || tokensOut) {
          events.push({
            kind: "cost",
            tokensIn,
            tokensOut
          });
        }
      }
      return { events };
    }
    default:
      return { events: [], unknownType: true };
  }
}

// src/main/providers/antigravity.ts
var MINIMUM_VERSION = "1.0.0";
var BINARY = "agy";
var DOCS_URL = "https://antigravity.google/docs";
var INSTALL_URL = "https://antigravity.google/docs/cli/reference";
var INSTALL_HINT = `Install Antigravity CLI from ${DOCS_URL} and run \`agy\` to authenticate.`;
var CAPABILITIES = {
  mcp: true,
  streamJson: true,
  abortSignal: true
};
var AntigravityProvider = class {
  id = "antigravity";
  capabilities = CAPABILITIES;
  minimumVersion = MINIMUM_VERSION;
  procs = new ProcessManager();
  async detect() {
    const binary = await whichBinary(BINARY);
    if (!binary) {
      return {
        installed: false,
        authStatus: "unknown",
        installHint: INSTALL_HINT,
        docsUrl: DOCS_URL,
        installUrl: INSTALL_URL,
        minimumVersion: MINIMUM_VERSION
      };
    }
    const probe = await probeVersion({ binary });
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      authStatus: "unknown",
      versionTooOld,
      minimumVersion: MINIMUM_VERSION,
      installHint: versionTooOld ? `Antigravity CLI ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION}. Update and retry.` : void 0,
      docsUrl: DOCS_URL,
      installUrl: INSTALL_URL
    };
  }
  async run(req) {
    const started = Date.now();
    const detection = await this.detect();
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: "error",
        code: "provider-not-installed",
        message: "Antigravity CLI (agy) is not installed or not on PATH.",
        recoverable: false,
        hint: INSTALL_HINT
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: "error",
        code: "provider-version-too-old",
        message: `Antigravity CLI ${detection.version} is older than ${MINIMUM_VERSION}.`,
        recoverable: false,
        hint: detection.installHint
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    const composedPrompt = req.systemPrompt ? `${req.systemPrompt}

---

${req.prompt}` : req.prompt;
    const promptFile = join(tmpdir(), `agy-prompt-${Date.now()}-${randomUUID()}.txt`);
    await writeFile(promptFile, composedPrompt, "utf-8");
    const isJsonMode = req.outputMode === "json" || !!req.jsonSchema;
    const args = [
      "--output-format",
      isJsonMode ? "json" : "stream-json",
      "--dangerously-skip-permissions"
    ];
    if (req.jsonSchema) {
      args.push("--json-schema", JSON.stringify(req.jsonSchema));
    }
    if (req.model) args.push("--model", req.model);
    args.push("-p", `Please read and follow the instructions in ${promptFile}`);
    req.onEvent({
      kind: "session-start",
      provider: "antigravity",
      model: req.model,
      cwd: req.cwd
    });
    let tokensIn = 0;
    let tokensOut = 0;
    let structuredOutput;
    let rawStdout = "";
    const parseCtx = createAntigravityParseContext();
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          if (isJsonMode) {
            rawStdout += line + "\n";
            return;
          }
          const parsed = parseAntigravityStreamJsonLine(line, parseCtx);
          if (parsed.unparseable) {
            if (line.trim()) {
              req.onEvent({ kind: "message", role: "assistant", text: line, markdown: false });
            }
            return;
          }
          for (const ev of parsed.events) {
            if (ev.kind === "cost") {
              if (ev.tokensIn) tokensIn += ev.tokensIn;
              if (ev.tokensOut) tokensOut += ev.tokensOut;
            }
            req.onEvent(ev);
          }
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          req.onEvent({ kind: "message", role: "system", text: line, markdown: false });
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: "error",
            code: "subprocess-crashed",
            message: `Failed to spawn agy: ${err.message}`,
            recoverable: false
          });
        }
      }
    );
    managed.child.stdin.end();
    try {
      const { code } = await managed.exit;
      const durationMs = Date.now() - started;
      if (isJsonMode && rawStdout.trim()) {
        try {
          const json = JSON.parse(rawStdout.trim());
          if (json.structured_output !== void 0) {
            structuredOutput = json.structured_output;
          } else if (json.response) {
            const match = json.response.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
            const candidateStr = match ? match[1].trim() : json.response.trim();
            try {
              structuredOutput = JSON.parse(candidateStr);
            } catch {
              structuredOutput = candidateStr;
            }
          }
          if (json.usage) {
            tokensIn = json.usage.input_tokens ?? 0;
            tokensOut = json.usage.output_tokens ?? 0;
          }
        } catch {
        }
      }
      req.onEvent({ kind: "session-end", durationMs, ok: code === 0 });
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: tokensIn || void 0,
        tokensOut: tokensOut || void 0,
        structuredOutput,
        rawOutput: rawStdout
      };
    } finally {
      await unlink(promptFile).catch(() => {
      });
    }
  }
  async cancel() {
    await this.procs.cancelCurrent();
  }
};

// src/main/streamParsers/stream-json.ts
function createStreamParseContext() {
  return { toolNames: /* @__PURE__ */ new Map() };
}
var IGNORED_TYPES = /* @__PURE__ */ new Set([
  "rate_limit_event",
  "stream_event",
  "control_request",
  "control_response",
  "summary"
]);
function parseClaudeStreamJsonLine(line, ctx) {
  const trimmed = line.trim();
  if (!trimmed) return { events: [] };
  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return { events: [], unparseable: true };
  }
  if (!payload || typeof payload !== "object") return { events: [], unparseable: true };
  const evt = payload;
  const type = typeof evt.type === "string" ? evt.type : "";
  if (IGNORED_TYPES.has(type)) return { events: [] };
  switch (type) {
    case "system": {
      if (typeof evt.error === "string") {
        return {
          events: [
            {
              kind: "error",
              code: "subprocess-crashed",
              message: String(evt.error),
              recoverable: false
            }
          ]
        };
      }
      return { events: [] };
    }
    case "assistant":
    case "message": {
      const envelope = evt.message ?? evt.content ?? evt.text;
      const blocks = contentBlocks(envelope);
      if (blocks) return { events: assistantBlockEvents(blocks, ctx) };
      const text = extractText(envelope);
      if (!text) return { events: [] };
      return {
        events: [{ kind: "message", role: "assistant", text, markdown: true }]
      };
    }
    case "user": {
      const blocks = contentBlocks(evt.message ?? evt.content);
      if (!blocks) return { events: [] };
      return { events: userBlockEvents(blocks, ctx) };
    }
    case "tool_use":
    case "tool-use": {
      const id = String(evt.id ?? evt.tool_use_id ?? generateId2());
      const tool = String(evt.name ?? evt.tool ?? "unknown");
      const input = evt.input ?? evt.arguments ?? {};
      ctx?.toolNames.set(id, tool);
      return { events: [{ kind: "tool-call", id, tool, input }] };
    }
    case "tool_result":
    case "tool-result": {
      const id = String(evt.tool_use_id ?? evt.id ?? generateId2());
      const tool = String(evt.name ?? evt.tool ?? ctx?.toolNames.get(id) ?? "unknown");
      const output = evt.content ?? evt.output ?? null;
      const ok = evt.is_error !== true && evt.error == null;
      return { events: [{ kind: "tool-result", id, tool, output, ok }] };
    }
    case "thinking": {
      const text = extractText(evt.message ?? evt.content ?? evt.text) ?? "";
      if (!text) return { events: [] };
      return { events: [{ kind: "thinking", text }] };
    }
    case "result":
    case "final": {
      const events = [];
      const text = extractText(evt.result ?? evt.message ?? evt.content ?? evt.text);
      if (text) {
        events.push({ kind: "message", role: "assistant", text, markdown: true, final: true });
      }
      if (evt.is_error === true || typeof evt.subtype === "string" && evt.subtype !== "success") {
        events.push({
          kind: "error",
          code: errorCodeForSubtype(evt.subtype),
          message: text || `Claude Code ended with "${String(evt.subtype ?? "error")}"`,
          recoverable: false
        });
      }
      const usage = evt.usage;
      const usdRaw = numOrUndef2(evt.cost_usd ?? evt.total_cost_usd);
      if (usage || usdRaw != null) {
        const tokensIn = numOrUndef2(usage?.input_tokens);
        const tokensOut = numOrUndef2(usage?.output_tokens);
        const cacheRead = numOrUndef2(usage?.cache_read_input_tokens);
        const cacheCreate = numOrUndef2(usage?.cache_creation_input_tokens);
        const subParts = [];
        if (cacheRead) subParts.push(`cache read ${cacheRead} tok`);
        if (cacheCreate) subParts.push(`cache wrote ${cacheCreate} tok`);
        const subQuota = typeof evt.subscription_usage === "string" ? evt.subscription_usage : null;
        if (subQuota) subParts.push(subQuota);
        if (tokensIn || tokensOut || usdRaw != null || subParts.length > 0) {
          events.push({
            kind: "cost",
            tokensIn,
            tokensOut,
            usd: usdRaw,
            subscriptionUsage: subParts.length > 0 ? subParts.join(", ") : void 0
          });
        }
      }
      return { events };
    }
    case "error": {
      const message = String(evt.message ?? evt.error ?? "CLI returned an error");
      return {
        events: [{ kind: "error", code: "unknown", message, recoverable: false }]
      };
    }
    default:
      return { events: [], unknownType: true };
  }
}
function assistantBlockEvents(blocks, ctx) {
  const events = [];
  const textParts = [];
  for (const block of blocks) {
    const kind = typeof block.type === "string" ? block.type : "";
    if (kind === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (kind === "thinking") {
      const text2 = typeof block.thinking === "string" ? block.thinking : extractText(block.text);
      if (text2) events.push({ kind: "thinking", text: text2 });
    } else if (kind === "tool_use") {
      const id = String(block.id ?? generateId2());
      const tool = String(block.name ?? "unknown");
      ctx?.toolNames.set(id, tool);
      events.push({ kind: "tool-call", id, tool, input: block.input ?? {} });
    }
  }
  const text = textParts.join("");
  if (text.trim()) {
    events.unshift({ kind: "message", role: "assistant", text, markdown: true });
  }
  return events;
}
function userBlockEvents(blocks, ctx) {
  const events = [];
  for (const block of blocks) {
    if (block.type !== "tool_result") continue;
    const id = String(block.tool_use_id ?? generateId2());
    events.push({
      kind: "tool-result",
      id,
      tool: ctx?.toolNames.get(id) ?? "unknown",
      output: block.content ?? null,
      ok: block.is_error !== true
    });
  }
  return events;
}
function contentBlocks(value) {
  if (!value || typeof value !== "object") return null;
  const obj = value;
  const content = Array.isArray(obj) ? obj : obj.content;
  if (!Array.isArray(content)) return null;
  const blocks = content.filter(
    (item) => !!item && typeof item === "object" && typeof item.type === "string"
  );
  return blocks.length > 0 ? blocks : null;
}
function errorCodeForSubtype(subtype) {
  const s = typeof subtype === "string" ? subtype : "";
  if (s.includes("max_turns") || s.includes("max_tokens")) return "context-overflow";
  if (s.includes("rate")) return "rate-limited";
  return "unknown";
}
function extractText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        const obj = item;
        if (typeof obj.text === "string") parts.push(obj.text);
      }
    }
    return parts.join("") || void 0;
  }
  if (value && typeof value === "object") {
    const obj = value;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    if (Array.isArray(obj.content)) return extractText(obj.content);
  }
  return void 0;
}
function numOrUndef2(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : void 0;
}
var _counter2 = 0;
function generateId2() {
  _counter2 = (_counter2 + 1) % 1e6;
  return `cli-${Date.now()}-${_counter2}`;
}

// src/main/providers/claude-code.ts
var MINIMUM_VERSION2 = "1.0.0";
var BINARY2 = "claude";
var DOCS_URL2 = "https://docs.claude.com/en/docs/claude-code";
var INSTALL_URL2 = "https://docs.anthropic.com/en/docs/claude-code/overview#installation";
var INSTALL_HINT2 = "Install Claude Code globally: `npm install -g @anthropic-ai/claude-code`, then run `claude login`.";
var CAPABILITIES2 = {
  mcp: true,
  streamJson: true,
  abortSignal: true
};
function prepareClaudeJsonSchema(rawSchema) {
  const schema = { ...rawSchema };
  if (schema.$schema && typeof schema.$schema === "string" && schema.$schema.includes("2020-12")) {
    schema.$schema = "http://json-schema.org/draft-07/schema#";
  }
  return schema;
}
var ClaudeCodeProvider = class {
  id = "claude-code";
  capabilities = CAPABILITIES2;
  minimumVersion = MINIMUM_VERSION2;
  procs = new ProcessManager();
  async detect() {
    const binary = await whichBinary(BINARY2);
    if (!binary) {
      return {
        installed: false,
        authStatus: "unknown",
        installHint: INSTALL_HINT2,
        docsUrl: DOCS_URL2,
        installUrl: INSTALL_URL2,
        minimumVersion: MINIMUM_VERSION2
      };
    }
    const probe = await probeVersion({ binary });
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION2);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      authStatus: "unknown",
      versionTooOld,
      minimumVersion: MINIMUM_VERSION2,
      installHint: versionTooOld ? `Claude Code ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION2}. Run \`npm install -g @anthropic-ai/claude-code\` to upgrade.` : void 0,
      docsUrl: DOCS_URL2,
      installUrl: INSTALL_URL2
    };
  }
  async run(req) {
    const started = Date.now();
    const detection = await this.detect();
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: "error",
        code: "provider-not-installed",
        message: "Claude Code is not installed or not on PATH.",
        recoverable: false,
        hint: INSTALL_HINT2
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: "error",
        code: "provider-version-too-old",
        message: `Claude Code ${detection.version} is older than ${MINIMUM_VERSION2}. Upgrade and retry.`,
        recoverable: false,
        hint: detection.installHint
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    const isJsonMode = req.outputMode === "json" || !!req.jsonSchema;
    const args = [
      "--print",
      "--output-format",
      isJsonMode ? "json" : "stream-json",
      "--verbose"
    ];
    if (req.dangerousSkipPermissions || !isJsonMode) {
      args.push("--dangerously-skip-permissions");
    }
    if (req.allowedTools && req.allowedTools.length > 0) {
      args.push("--allowedTools", req.allowedTools.join(","));
    }
    if (req.jsonSchema) {
      const schema = prepareClaudeJsonSchema(req.jsonSchema);
      args.push("--json-schema", JSON.stringify(schema));
    }
    if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
    if (req.model) args.push("--model", req.model);
    if (req.effort) args.push("--effort", req.effort);
    if (req.systemPrompt) args.push("--system-prompt", req.systemPrompt);
    req.onEvent({ kind: "session-start", provider: "claude-code", model: req.model, cwd: req.cwd });
    let unparseableHits = 0;
    let warnedFallback = false;
    let warnedSchemaDrift = false;
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd;
    let structuredOutput;
    let error;
    let sessionId;
    let rawStdout = "";
    const parseCtx = createStreamParseContext();
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          if (isJsonMode) {
            rawStdout += line + "\n";
            return;
          }
          const parsed = parseClaudeStreamJsonLine(line, parseCtx);
          if (parsed.unknownType) {
            if (!warnedSchemaDrift) {
              warnedSchemaDrift = true;
              req.onEvent({
                kind: "message",
                role: "system",
                text: "Claude Code emitted stream-json event types this build does not recognise; they are being ignored. Consider updating cli-agents.",
                markdown: false
              });
            }
            return;
          }
          if (parsed.unparseable) {
            unparseableHits += 1;
            if (!warnedFallback && unparseableHits >= 3) {
              warnedFallback = true;
              req.onEvent({
                kind: "message",
                role: "system",
                text: "Claude Code is not emitting stream-json; falling back to raw text mode for this session. Consider updating the CLI.",
                markdown: false
              });
            }
            if (warnedFallback) {
              req.onEvent({ kind: "message", role: "assistant", text: line, markdown: false });
            }
            return;
          }
          for (const ev of parsed.events) {
            if (ev.kind === "cost") {
              if (ev.tokensIn) tokensIn += ev.tokensIn;
              if (ev.tokensOut) tokensOut += ev.tokensOut;
            }
            req.onEvent(ev);
          }
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          req.onEvent({ kind: "message", role: "system", text: line, markdown: false });
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: "error",
            code: "subprocess-crashed",
            message: `Failed to spawn claude: ${err.message}`,
            recoverable: false
          });
        }
      }
    );
    try {
      managed.child.stdin.write(req.prompt);
      managed.child.stdin.end();
    } catch {
    }
    const { code, timedOut } = await managed.exit;
    const durationMs = Date.now() - started;
    if (isJsonMode && rawStdout.trim()) {
      const parsed = parseClaudeJsonOutput(rawStdout);
      structuredOutput = parsed.structuredOutput;
      error = parsed.error;
      sessionId = parsed.sessionId;
      if (parsed.costUsd !== void 0) costUsd = parsed.costUsd;
      if (parsed.tokensIn !== void 0) tokensIn = parsed.tokensIn;
      if (parsed.tokensOut !== void 0) tokensOut = parsed.tokensOut;
    }
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
      error = {
        code: "cancelled",
        message: `Claude Code session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
      };
    }
    req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut });
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: tokensIn || void 0,
      tokensOut: tokensOut || void 0,
      costUsd,
      structuredOutput,
      rawOutput: rawStdout,
      ...error ? { error } : {},
      ...sessionId ? { sessionId } : {},
      ...timedOut ? { timedOut } : {}
    };
  }
  async cancel() {
    await this.procs.cancelCurrent();
  }
};
var QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota/i;
function classifyClaudeResultError(json) {
  const status = typeof json.api_error_status === "number" ? json.api_error_status : void 0;
  const text = typeof json.result === "string" && json.result.trim() ? json.result.trim() : `Claude Code session failed (${json.subtype ?? json.terminal_reason ?? "unknown error"})`;
  const quota = status === 429 || QUOTA_TEXT.test(text);
  return {
    code: quota ? "quota-exceeded" : "unknown",
    message: text,
    ...status !== void 0 ? { status } : {}
  };
}
function parseClaudeJsonOutput(rawStdout) {
  let json;
  try {
    json = JSON.parse(rawStdout.trim());
  } catch {
    return {};
  }
  const sessionId = Array.isArray(json) ? [...json].reverse().find((e) => typeof e?.session_id === "string")?.session_id : typeof json?.session_id === "string" ? json.session_id : void 0;
  if (Array.isArray(json)) {
    json = [...json].reverse().find((e) => e && typeof e === "object" && e.type === "result");
    if (!json) return sessionId ? { sessionId } : {};
  }
  if (!json || typeof json !== "object") return {};
  const out = sessionId ? { sessionId } : {};
  if (json.is_error === true) out.error = classifyClaudeResultError(json);
  if (json.structured_output !== void 0) {
    out.structuredOutput = json.structured_output;
  } else if (json.result && !out.error) {
    try {
      out.structuredOutput = JSON.parse(json.result);
    } catch {
      out.structuredOutput = json.result;
    }
  }
  if (typeof json.total_cost_usd === "number") out.costUsd = json.total_cost_usd;
  if (json.usage) {
    out.tokensIn = json.usage.input_tokens ?? 0;
    out.tokensOut = json.usage.output_tokens ?? 0;
  }
  return out;
}

// src/main/providers/codex.ts
import fs from "fs";
import os from "os";
import path from "path";

// src/main/streamParsers/codex-events.ts
function createCodexParseContext() {
  return { tokensIn: 0, tokensOut: 0 };
}
var QUOTA_TEXT2 = /usage limit|rate limit|quota|too many requests|429/i;
function classifyCodexError(message) {
  return { code: QUOTA_TEXT2.test(message) ? "quota-exceeded" : "unknown", message };
}
function parseCodexLine(line, ctx) {
  const trimmed = line.trim();
  if (!trimmed) return { events: [] };
  let json;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return { events: [], unparseable: true };
  }
  if (!json || typeof json !== "object") return { events: [], unparseable: true };
  switch (json.type) {
    case "thread.started":
      if (typeof json.thread_id === "string") ctx.threadId = json.thread_id;
      return { events: [] };
    case "item.completed":
    case "item.updated": {
      const item = json.item ?? {};
      if (item.type === "agent_message" && typeof item.text === "string") {
        if (json.type === "item.completed") ctx.lastMessage = item.text;
        return { events: [{ kind: "message", role: "assistant", text: item.text, markdown: true }] };
      }
      if (item.type === "reasoning" && typeof item.text === "string") {
        return { events: [{ kind: "thinking", text: item.text }] };
      }
      return { events: [] };
    }
    case "turn.completed": {
      const usage = json.usage ?? {};
      const tokensIn = Number(usage.input_tokens ?? 0) || 0;
      const tokensOut = Number(usage.output_tokens ?? 0) || 0;
      ctx.tokensIn += tokensIn;
      ctx.tokensOut += tokensOut;
      return { events: [{ kind: "cost", tokensIn, tokensOut }] };
    }
    case "turn.failed":
    case "error": {
      const message = typeof json.message === "string" ? json.message : typeof json.error?.message === "string" ? json.error.message : "Codex session failed";
      ctx.error = classifyCodexError(message);
      return {
        events: [{ kind: "error", code: ctx.error.code, message, recoverable: ctx.error.code !== "quota-exceeded" }]
      };
    }
    default:
      return { events: [] };
  }
}

// src/main/providers/codex.ts
var MINIMUM_VERSION3 = "0.40.0";
var BINARY3 = "codex";
var DOCS_URL3 = "https://developers.openai.com/codex/cli";
var INSTALL_URL3 = "https://developers.openai.com/codex/cli";
var INSTALL_HINT3 = "Install Codex CLI: `npm install -g @openai/codex`, then run `codex login`.";
var CAPABILITIES3 = {
  mcp: false,
  streamJson: true,
  abortSignal: true
};
function prepareCodexJsonSchema(schema) {
  if (Array.isArray(schema)) return schema.map(prepareCodexJsonSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) out[k] = prepareCodexJsonSchema(v);
  if (out.type === "object" && out.additionalProperties === void 0) out.additionalProperties = false;
  return out;
}
function buildCodexArgs(req, files) {
  const args = ["exec", "--json", "--skip-git-repo-check", "--color", "never", "-C", req.cwd];
  if (req.dangerousSkipPermissions) args.push("--dangerously-bypass-approvals-and-sandbox");
  else args.push("--sandbox", "workspace-write");
  if (req.model) args.push("--model", req.model);
  if (req.effort) args.push("-c", `model_reasoning_effort="${req.effort}"`);
  if (files.schemaFile) args.push("--output-schema", files.schemaFile);
  args.push("--output-last-message", files.lastMessageFile);
  args.push("-");
  return args;
}
var CodexProvider = class {
  id = "codex";
  capabilities = CAPABILITIES3;
  minimumVersion = MINIMUM_VERSION3;
  procs = new ProcessManager();
  async detect() {
    const binary = await whichBinary(BINARY3);
    if (!binary) {
      return {
        installed: false,
        authStatus: "unknown",
        installHint: INSTALL_HINT3,
        docsUrl: DOCS_URL3,
        installUrl: INSTALL_URL3,
        minimumVersion: MINIMUM_VERSION3
      };
    }
    const probe = await probeVersion({ binary });
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION3);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      authStatus: "unknown",
      versionTooOld,
      minimumVersion: MINIMUM_VERSION3,
      installHint: versionTooOld ? `Codex ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION3}. Run \`npm install -g @openai/codex\` to upgrade.` : void 0,
      docsUrl: DOCS_URL3,
      installUrl: INSTALL_URL3
    };
  }
  async run(req) {
    const started = Date.now();
    const detection = await this.detect();
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: "error",
        code: "provider-not-installed",
        message: "Codex CLI is not installed or not on PATH.",
        recoverable: false,
        hint: INSTALL_HINT3
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: "error",
        code: "provider-version-too-old",
        message: `Codex ${detection.version} is older than ${MINIMUM_VERSION3}. Upgrade and retry.`,
        recoverable: false,
        hint: detection.installHint
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cli-agents-codex-"));
    const lastMessageFile = path.join(tmp, "last-message.txt");
    let schemaFile;
    if (req.jsonSchema) {
      schemaFile = path.join(tmp, "schema.json");
      fs.writeFileSync(schemaFile, JSON.stringify(prepareCodexJsonSchema(req.jsonSchema)), "utf-8");
    }
    const args = buildCodexArgs(req, { schemaFile, lastMessageFile });
    req.onEvent({ kind: "session-start", provider: "codex", model: req.model, cwd: req.cwd });
    const ctx = createCodexParseContext();
    let rawStdout = "";
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          rawStdout += line + "\n";
          for (const ev of parseCodexLine(line, ctx).events) req.onEvent(ev);
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          req.onEvent({ kind: "message", role: "system", text: line, markdown: false });
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: "error",
            code: "subprocess-crashed",
            message: `Failed to spawn codex: ${err.message}`,
            recoverable: false
          });
        }
      }
    );
    try {
      managed.child.stdin.write(req.systemPrompt ? `${req.systemPrompt}

---

${req.prompt}` : req.prompt);
      managed.child.stdin.end();
    } catch {
    }
    const { code, timedOut } = await managed.exit;
    const durationMs = Date.now() - started;
    let lastMessage = ctx.lastMessage;
    if (fs.existsSync(lastMessageFile)) {
      const fromFile = fs.readFileSync(lastMessageFile, "utf-8").trim();
      if (fromFile) lastMessage = fromFile;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    let structuredOutput;
    if (lastMessage !== void 0 && req.jsonSchema) {
      try {
        structuredOutput = JSON.parse(lastMessage);
      } catch {
        structuredOutput = lastMessage;
      }
    } else {
      structuredOutput = lastMessage;
    }
    let error = ctx.error;
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
      error = { code: "cancelled", message: `Codex session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}` };
    }
    req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: ctx.tokensIn || void 0,
      tokensOut: ctx.tokensOut || void 0,
      structuredOutput,
      rawOutput: rawStdout,
      ...error ? { error } : {},
      ...ctx.threadId ? { sessionId: ctx.threadId } : {},
      ...timedOut ? { timedOut } : {}
    };
  }
  async cancel() {
    await this.procs.cancelCurrent();
  }
};

// src/main/providers/fake.ts
import fs2 from "fs";
import path2 from "path";
var CAPABILITIES4 = { mcp: false, streamJson: false, abortSignal: true };
var FakeProvider = class {
  id = "fake";
  capabilities = CAPABILITIES4;
  minimumVersion = "0.0.0";
  calls = [];
  steps;
  used = /* @__PURE__ */ new Set();
  constructor(script = []) {
    if (typeof script === "string") {
      this.steps = JSON.parse(fs2.readFileSync(script, "utf-8")).steps;
    } else {
      this.steps = Array.isArray(script) ? script : script.steps;
    }
  }
  async detect() {
    return { installed: true, version: "0.0.0", binaryPath: "fake", authStatus: "ok" };
  }
  async run(req) {
    this.calls.push({
      model: req.model,
      effort: req.effort,
      prompt: req.prompt,
      ...req.resumeSessionId ? { resumeSessionId: req.resumeSessionId } : {}
    });
    req.onEvent({ kind: "session-start", provider: "fake", model: req.model, cwd: req.cwd });
    const index = this.steps.findIndex(
      (s, i) => !this.used.has(i) && (s.match?.model === void 0 || s.match.model === req.model) && (s.match?.promptIncludes === void 0 || req.prompt.includes(s.match.promptIncludes))
    );
    if (index < 0) {
      const error = {
        code: "subprocess-crashed",
        message: `fake provider has no scripted step left for model ${req.model ?? "(default)"}`
      };
      req.onEvent({ kind: "error", code: error.code, message: error.message, recoverable: false });
      req.onEvent({ kind: "session-end", durationMs: 0, ok: false });
      return { exitCode: 1, durationMs: 0, error };
    }
    const step = this.steps[index];
    if (!step.repeat) this.used.add(index);
    const durationMs = step.durationMs ?? 1;
    if (step.writeFiles) {
      for (const [rel, content] of Object.entries(step.writeFiles)) {
        if (!rel || path2.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
          throw new Error(`fake provider: writeFiles path '${rel}' must be relative and inside the working directory`);
        }
        const file = path2.join(req.cwd, rel);
        fs2.mkdirSync(path2.dirname(file), { recursive: true });
        fs2.writeFileSync(file, content, "utf-8");
      }
    }
    if (step.error) {
      req.onEvent({ kind: "error", code: step.error.code, message: step.error.message, recoverable: false });
    }
    req.onEvent({ kind: "session-end", durationMs, ok: !step.error });
    return {
      exitCode: step.exitCode ?? (step.error ? 1 : 0),
      durationMs,
      ...step.tokensIn !== void 0 ? { tokensIn: step.tokensIn } : {},
      ...step.tokensOut !== void 0 ? { tokensOut: step.tokensOut } : {},
      ...step.output !== void 0 ? { structuredOutput: step.output, rawOutput: JSON.stringify(step.output) } : {},
      ...step.error ? { error: step.error } : {},
      ...step.sessionId ? { sessionId: step.sessionId } : {}
    };
  }
  async cancel() {
  }
};

// src/main/streamParsers/gemini-events.ts
var TOOL_LINE = /^\[tool:([^\]]+)\]\s*(.*)$/i;
var ERROR_LINE = /^(?:error|fatal)[:\s]+(.+)$/i;
var _counter3 = 0;
function generateId3() {
  _counter3 = (_counter3 + 1) % 1e6;
  return `gemini-${Date.now()}-${_counter3}`;
}
function parseGeminiLine(line) {
  const text = line.trim();
  if (!text) return [];
  const toolMatch = TOOL_LINE.exec(text);
  if (toolMatch) {
    const tool = toolMatch[1].trim();
    const rest = toolMatch[2].trim();
    const id = generateId3();
    if (rest.startsWith("->") || /^result/i.test(rest)) {
      const output = rest.replace(/^->|^result[:\s]+/i, "").trim();
      return [{ kind: "tool-result", id, tool, output, ok: true }];
    }
    return [{ kind: "tool-call", id, tool, input: rest }];
  }
  const errMatch = ERROR_LINE.exec(text);
  if (errMatch) {
    return [
      {
        kind: "error",
        code: "unknown",
        message: errMatch[1],
        recoverable: false
      }
    ];
  }
  return [{ kind: "message", role: "assistant", text, markdown: false }];
}
var GEMINI_QUOTA_TEXT = /rate limit|quota|too many requests|429|resource_exhausted/i;
var GEMINI_AUTH_TEXT = /IneligibleTierError|Error authenticating|no longer supported|UNAUTHENTICATED|not logged in|please (?:log ?in|sign in)|invalid api key/i;
function classifyGeminiError(message, status) {
  if (GEMINI_AUTH_TEXT.test(message)) {
    return { code: "provider-not-authenticated", message, ...status !== void 0 ? { status } : {} };
  }
  const quota = status === 429 || GEMINI_QUOTA_TEXT.test(message);
  return { code: quota ? "quota-exceeded" : "unknown", message, ...status !== void 0 ? { status } : {} };
}
function parseGeminiJsonOutput(rawStdout) {
  let json;
  try {
    json = JSON.parse(rawStdout.trim());
  } catch {
    return {};
  }
  if (!json || typeof json !== "object") return {};
  const out = {};
  if (typeof json.session_id === "string" && json.session_id) out.sessionId = json.session_id;
  if (json.error && typeof json.error === "object") {
    const message = typeof json.error.message === "string" && json.error.message ? json.error.message : "Gemini CLI session failed";
    out.error = classifyGeminiError(message, typeof json.error.code === "number" ? json.error.code : void 0);
  }
  const models = json.stats?.models;
  if (models && typeof models === "object") {
    let tokensIn = 0;
    let tokensOut = 0;
    for (const entry of Object.values(models)) {
      const tokens = entry?.tokens;
      if (!tokens || typeof tokens !== "object") continue;
      if (typeof tokens.prompt === "number") tokensIn += tokens.prompt;
      if (typeof tokens.candidates === "number") tokensOut += tokens.candidates;
      else if (typeof tokens.total === "number" && typeof tokens.prompt === "number") {
        tokensOut += Math.max(0, tokens.total - tokens.prompt);
      }
    }
    if (tokensIn) out.tokensIn = tokensIn;
    if (tokensOut) out.tokensOut = tokensOut;
  }
  if (typeof json.response === "string" && json.response.trim()) out.response = json.response;
  return out;
}

// src/main/providers/gemini-cli.ts
var MINIMUM_VERSION4 = "0.1.0";
var BINARY4 = "gemini";
var DOCS_URL4 = "https://github.com/google-gemini/gemini-cli";
var INSTALL_URL4 = "https://github.com/google-gemini/gemini-cli?tab=readme-ov-file#installation";
var INSTALL_HINT4 = `Install the Gemini CLI from ${DOCS_URL4} and authenticate.`;
var CAPABILITIES5 = {
  mcp: true,
  streamJson: false,
  abortSignal: true
};
var GeminiCliProvider = class {
  id = "gemini-cli";
  capabilities = CAPABILITIES5;
  minimumVersion = MINIMUM_VERSION4;
  procs = new ProcessManager();
  async detect() {
    const binary = await whichBinary(BINARY4);
    if (!binary) {
      return {
        installed: false,
        authStatus: "unknown",
        installHint: INSTALL_HINT4,
        docsUrl: DOCS_URL4,
        installUrl: INSTALL_URL4,
        minimumVersion: MINIMUM_VERSION4
      };
    }
    const probe = await probeVersion({ binary });
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION4);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      authStatus: "unknown",
      versionTooOld,
      minimumVersion: MINIMUM_VERSION4,
      installHint: versionTooOld ? `Gemini CLI ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION4}. Update and retry.` : void 0,
      docsUrl: DOCS_URL4,
      installUrl: INSTALL_URL4
    };
  }
  async run(req) {
    const started = Date.now();
    const detection = await this.detect();
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: "error",
        code: "provider-not-installed",
        message: "Gemini CLI is not installed or not on PATH.",
        recoverable: false,
        hint: INSTALL_HINT4
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: "error",
        code: "provider-version-too-old",
        message: `Gemini CLI ${detection.version} is older than ${MINIMUM_VERSION4}.`,
        recoverable: false,
        hint: detection.installHint
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    const isJsonMode = req.outputMode === "json" || !!req.jsonSchema;
    const args = ["--yolo"];
    const composedPrompt = req.systemPrompt ? `${req.systemPrompt}

---

${req.prompt}` : req.prompt;
    if (isJsonMode) {
      args.push("--output-format", "json");
      args.push("-p", composedPrompt);
    }
    if (req.model) args.push("--model", req.model);
    req.onEvent({ kind: "session-start", provider: "gemini-cli", model: req.model, cwd: req.cwd });
    let rawStdout = "";
    const stderrLines = [];
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        // Project folders are user-owned and explicitly opted into for execution;
        // trust the workspace so headless runs don't hit the interactive prompt.
        // See https://geminicli.com/docs/cli/trusted-folders/#headless-and-automated-environments
        env: { GEMINI_CLI_TRUST_WORKSPACE: "true" },
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          rawStdout += `${line}
`;
          if (isJsonMode) return;
          for (const ev of parseGeminiLine(line)) req.onEvent(ev);
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          stderrLines.push(line);
          req.onEvent({ kind: "message", role: "system", text: line, markdown: false });
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: "error",
            code: "subprocess-crashed",
            message: `Failed to spawn gemini: ${err.message}`,
            recoverable: false
          });
        }
      }
    );
    if (isJsonMode) {
      try {
        managed.child.stdin.end();
      } catch {
      }
    } else {
      try {
        managed.child.stdin.write(composedPrompt);
        managed.child.stdin.end();
      } catch {
      }
    }
    const { code, timedOut } = await managed.exit;
    const durationMs = Date.now() - started;
    let structuredOutput;
    let tokensIn;
    let tokensOut;
    let sessionId;
    let error;
    if (isJsonMode && rawStdout.trim()) {
      const parsed = parseGeminiJsonOutput(rawStdout);
      tokensIn = parsed.tokensIn;
      tokensOut = parsed.tokensOut;
      sessionId = parsed.sessionId;
      error = parsed.error;
      if (parsed.response) {
        req.onEvent({ kind: "message", role: "assistant", text: parsed.response, markdown: true });
        const extracted = extractJsonCandidate(parsed.response);
        structuredOutput = extracted !== void 0 ? extracted : parsed.response;
      }
    }
    if (!error && code !== 0 && !timedOut) {
      const stderr = stderrLines.join("\n");
      const classified = classifyGeminiError(stderr);
      if (classified.code !== "unknown") {
        error = { ...classified, message: stderrLines.find((l) => /Error|not supported|log ?in/i.test(l)) ?? stderrLines[0] ?? classified.message };
      }
    }
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
      error = {
        code: "cancelled",
        message: `Gemini CLI session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
      };
    }
    req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
    return {
      exitCode: code ?? -1,
      durationMs,
      ...tokensIn ? { tokensIn } : {},
      ...tokensOut ? { tokensOut } : {},
      ...structuredOutput !== void 0 ? { structuredOutput } : {},
      ...rawStdout ? { rawOutput: rawStdout } : {},
      ...error ? { error } : {},
      ...sessionId ? { sessionId } : {},
      ...timedOut ? { timedOut } : {}
    };
  }
  async cancel() {
    await this.procs.cancelCurrent();
  }
};

// src/main/streamParsers/opencode-events.ts
var _counter4 = 0;
function generateId4() {
  _counter4 = (_counter4 + 1) % 1e6;
  return `opencode-${Date.now()}-${_counter4}`;
}
function parseOpenCodeLine(line) {
  const text = line.trim();
  if (!text) return [];
  if (text.startsWith("{")) {
    try {
      const evt = JSON.parse(text);
      const type = String(evt.event ?? evt.type ?? "");
      switch (type) {
        case "assistant":
        case "message":
          return [
            {
              kind: "message",
              role: "assistant",
              text: String(evt.text ?? evt.content ?? ""),
              markdown: true
            }
          ];
        case "tool_call":
        case "tool-call":
          return [
            {
              kind: "tool-call",
              id: String(evt.id ?? generateId4()),
              tool: String(evt.tool ?? evt.name ?? "unknown"),
              input: evt.input ?? evt.arguments ?? {}
            }
          ];
        case "tool_result":
        case "tool-result":
          return [
            {
              kind: "tool-result",
              id: String(evt.id ?? generateId4()),
              tool: String(evt.tool ?? evt.name ?? "unknown"),
              output: evt.output ?? evt.result ?? null,
              ok: evt.is_error !== true && evt.error == null
            }
          ];
        case "usage":
          return [
            {
              kind: "cost",
              tokensIn: typeof evt.input_tokens === "number" ? evt.input_tokens : void 0,
              tokensOut: typeof evt.output_tokens === "number" ? evt.output_tokens : void 0
            }
          ];
        case "error":
          return [
            {
              kind: "error",
              code: "unknown",
              message: String(evt.message ?? evt.error ?? "OpenCode reported an error"),
              recoverable: false
            }
          ];
      }
    } catch {
    }
  }
  return [{ kind: "message", role: "assistant", text, markdown: false }];
}
function createOpenCodeJsonContext() {
  return { texts: [], tokensIn: 0, tokensOut: 0, costUsd: 0 };
}
var OPENCODE_QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota|too many requests|429/i;
function classifyOpenCodeError(message) {
  return { code: OPENCODE_QUOTA_TEXT.test(message) ? "quota-exceeded" : "unknown", message };
}
var num = (v) => typeof v === "number" && Number.isFinite(v) ? v : 0;
function parseOpenCodeJsonLine(line, ctx) {
  const text = line.trim();
  if (!text) return [];
  let evt;
  try {
    evt = JSON.parse(text);
  } catch {
    return [{ kind: "message", role: "assistant", text, markdown: false }];
  }
  if (!evt || typeof evt !== "object" || typeof evt.type !== "string") {
    return parseOpenCodeLine(line);
  }
  if (typeof evt.sessionID === "string" && !ctx.sessionId) ctx.sessionId = evt.sessionID;
  const part = evt.part ?? {};
  switch (evt.type) {
    case "text": {
      const t = typeof part.text === "string" ? part.text : "";
      if (!t) return [];
      ctx.texts.push(t);
      return [{ kind: "message", role: "assistant", text: t, markdown: true }];
    }
    case "tool_use": {
      const tool = typeof part.tool === "string" ? part.tool : "unknown";
      const id = typeof part.id === "string" ? part.id : typeof part.callID === "string" ? part.callID : generateId4();
      const state = part.state ?? {};
      return [{ kind: "tool-call", id, tool, input: state.input ?? part.input ?? {} }];
    }
    case "step_start":
      return [];
    case "step_finish": {
      const tokens = part.tokens ?? {};
      const tokensIn = num(tokens.input);
      const tokensOut = num(tokens.output);
      ctx.tokensIn += tokensIn;
      ctx.tokensOut += tokensOut;
      ctx.costUsd += num(part.cost);
      if (tokensIn || tokensOut) return [{ kind: "cost", tokensIn, tokensOut }];
      return [];
    }
    case "error": {
      const err = evt.error ?? {};
      const data = err.data ?? {};
      const message = typeof data.message === "string" && data.message ? data.message : typeof err.message === "string" && err.message ? err.message : typeof err.name === "string" && err.name ? `OpenCode reported an error (${err.name})` : typeof evt.message === "string" && evt.message ? evt.message : "OpenCode reported an error";
      ctx.error = classifyOpenCodeError(message);
      return [
        {
          kind: "error",
          code: ctx.error.code,
          message,
          recoverable: ctx.error.code !== "quota-exceeded"
        }
      ];
    }
    default:
      return [];
  }
}

// src/main/providers/opencode.ts
var MINIMUM_VERSION5 = "0.1.0";
var BINARY5 = "opencode";
var DOCS_URL5 = "https://opencode.ai";
var INSTALL_URL5 = "https://opencode.ai/docs/getting-started";
var INSTALL_HINT5 = `Install OpenCode from ${DOCS_URL5} and run \`opencode --version\` to verify.`;
var CAPABILITIES6 = {
  mcp: true,
  streamJson: false,
  abortSignal: true
};
var OpenCodeProvider = class {
  id = "opencode";
  capabilities = CAPABILITIES6;
  minimumVersion = MINIMUM_VERSION5;
  procs = new ProcessManager();
  async detect() {
    const binary = await whichBinary(BINARY5);
    if (!binary) {
      return {
        installed: false,
        authStatus: "unknown",
        installHint: INSTALL_HINT5,
        docsUrl: DOCS_URL5,
        installUrl: INSTALL_URL5,
        minimumVersion: MINIMUM_VERSION5
      };
    }
    const probe = await probeVersion({ binary });
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION5);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      authStatus: "unknown",
      versionTooOld,
      minimumVersion: MINIMUM_VERSION5,
      installHint: versionTooOld ? `OpenCode ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION5}. Update and retry.` : void 0,
      docsUrl: DOCS_URL5,
      installUrl: INSTALL_URL5
    };
  }
  async run(req) {
    const started = Date.now();
    const detection = await this.detect();
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: "error",
        code: "provider-not-installed",
        message: "OpenCode is not installed or not on PATH.",
        recoverable: false,
        hint: INSTALL_HINT5
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: "error",
        code: "provider-version-too-old",
        message: `OpenCode ${detection.version} is older than ${MINIMUM_VERSION5}.`,
        recoverable: false,
        hint: detection.installHint
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    const isJsonMode = req.outputMode === "json" || !!req.jsonSchema;
    const args = ["run", "--format", isJsonMode ? "json" : "default"];
    if (req.model) args.push("--model", req.model);
    if (req.resumeSessionId) args.push("--session", req.resumeSessionId);
    req.onEvent({ kind: "session-start", provider: "opencode", model: req.model, cwd: req.cwd });
    const ctx = createOpenCodeJsonContext();
    let rawStdout = "";
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          rawStdout += `${line}
`;
          const events = isJsonMode ? parseOpenCodeJsonLine(line, ctx) : parseOpenCodeLine(line);
          for (const ev of events) req.onEvent(ev);
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          req.onEvent({ kind: "message", role: "system", text: line, markdown: false });
        },
        onSpawnError: (err) => {
          req.onEvent({
            kind: "error",
            code: "subprocess-crashed",
            message: `Failed to spawn opencode: ${err.message}`,
            recoverable: false
          });
        }
      }
    );
    const composedPrompt = req.systemPrompt ? `${req.systemPrompt}

---

${req.prompt}` : req.prompt;
    try {
      managed.child.stdin.write(composedPrompt);
      managed.child.stdin.end();
    } catch {
    }
    const { code, timedOut } = await managed.exit;
    const durationMs = Date.now() - started;
    let structuredOutput;
    const answerText = ctx.texts.join("");
    if (isJsonMode && answerText.trim()) {
      const extracted = extractJsonCandidate(answerText);
      structuredOutput = extracted !== void 0 ? extracted : answerText;
    }
    let error = ctx.error;
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
      error = {
        code: "cancelled",
        message: `OpenCode session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
      };
    }
    req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: ctx.tokensIn || void 0,
      tokensOut: ctx.tokensOut || void 0,
      costUsd: ctx.costUsd || void 0,
      ...structuredOutput !== void 0 ? { structuredOutput } : {},
      ...rawStdout ? { rawOutput: rawStdout } : {},
      ...error ? { error } : {},
      ...ctx.sessionId ? { sessionId: ctx.sessionId } : {},
      ...timedOut ? { timedOut } : {}
    };
  }
  async cancel() {
    await this.procs.cancelCurrent();
  }
};

// src/main/registry.ts
var CliAgentRegistry = class {
  providers;
  detectionCache = /* @__PURE__ */ new Map();
  TTL_MS = 3e4;
  constructor(providers) {
    const map = /* @__PURE__ */ new Map();
    map.set("antigravity", providers?.antigravity ?? new AntigravityProvider());
    map.set("claude-code", providers?.["claude-code"] ?? new ClaudeCodeProvider());
    map.set("codex", providers?.codex ?? new CodexProvider());
    map.set("fake", providers?.fake ?? new FakeProvider());
    map.set("gemini-cli", providers?.["gemini-cli"] ?? new GeminiCliProvider());
    map.set("opencode", providers?.["opencode"] ?? new OpenCodeProvider());
    this.providers = map;
  }
  get(id) {
    const p = this.providers.get(id);
    if (!p) throw new Error(`Unknown CLI provider: ${id}`);
    return p;
  }
  list() {
    return [...this.providers.values()];
  }
  async detect(id, opts) {
    const cached = this.detectionCache.get(id);
    if (cached && !opts?.force && Date.now() - cached.at < this.TTL_MS) {
      return cached.result;
    }
    const result = await this.get(id).detect();
    this.detectionCache.set(id, { at: Date.now(), result });
    return result;
  }
  async detectAll(opts) {
    const results = await Promise.all(CLI_PROVIDER_IDS.map((id) => this.detect(id, opts)));
    return Object.fromEntries(CLI_PROVIDER_IDS.map((id, i) => [id, results[i]]));
  }
  /**
   * Convert detection results to the `ProviderStatus` shape used elsewhere
   * by callers (a settings screen, a default-provider picker).
   */
  async getProviderStatuses(opts) {
    const all = await this.detectAll(opts);
    return Object.entries(all).map(([id, det]) => detectionToStatus(id, det));
  }
  invalidateCache(id) {
    if (id) this.detectionCache.delete(id);
    else this.detectionCache.clear();
  }
  /**
   * Cancel any active subprocess across every provider — call on shutdown.
   */
  async cancelAll() {
    await Promise.all(this.list().map((p) => p.cancel()));
  }
};
function detectionToStatus(id, det) {
  let reason;
  let available = false;
  if (!det.installed) {
    reason = "not-installed";
  } else if (det.versionTooOld) {
    reason = "version-mismatch";
  } else if (det.authStatus === "missing") {
    reason = "not-authenticated";
  } else {
    reason = "ready";
    available = true;
  }
  return {
    id,
    available,
    reason,
    version: det.version,
    installHint: det.installHint,
    docsUrl: det.docsUrl,
    installUrl: det.installUrl
  };
}
export {
  AntigravityProvider,
  CLI_PROVIDER_IDS,
  ClaudeCodeProvider,
  CliAgentRegistry,
  CodexProvider,
  DEFAULT_TERMINATION_LADDER,
  FakeProvider,
  GeminiCliProvider,
  OpenCodeProvider,
  ProcessManager,
  buildCodexArgs,
  classifyCodexError,
  classifyGeminiError,
  classifyOpenCodeError,
  compareSemver,
  createAntigravityParseContext,
  createCodexParseContext,
  createOpenCodeJsonContext,
  extractJsonCandidate,
  isVersionAtLeast,
  parseAntigravityStreamJsonLine,
  parseClaudeStreamJsonLine,
  parseCodexLine,
  parseGeminiJsonOutput,
  parseGeminiLine,
  parseOpenCodeJsonLine,
  parseOpenCodeLine,
  prepareCodexJsonSchema,
  probeVersion,
  whichBinary
};
