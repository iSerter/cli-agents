// src/common/types.ts
var CLI_PROVIDER_IDS = [
  "antigravity",
  "claude-code",
  "codex",
  "fake",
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

// src/main/envAllowlist.ts
var EXACT_ALLOWED_ENV_KEYS = /* @__PURE__ */ new Set([
  // Standard POSIX runtime & locale
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TZ",
  "SSH_AUTH_SOCK",
  // OS XDG & vendor subscription credential paths
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "CODEX_HOME",
  // Headless Claude setup-token OAuth credential (explicitly subscription OAuth, not API key)
  "CLAUDE_CODE_OAUTH_TOKEN",
  // macOS Keychain / system encoding
  "__CF_USER_TEXT_ENCODING",
  "SECURITYSESSIONID",
  // Cross-platform Windows essentials
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP"
]);
var VITEST_TEST_MODE_KEYS = /* @__PURE__ */ new Set([
  "FAKE_CLAUDE_MODE",
  "FAKE_CODEX_MODE",
  "FAKE_OPENCODE_MODE",
  "FAKE_AGY_MODE"
]);
var FORBIDDEN_PATTERNS = [
  /_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^OPENAI_API_KEY$/i,
  /^GEMINI_API_KEY$/i,
  /^GOOGLE_API_KEY$/i,
  /^OPENROUTER_API_KEY$/i,
  /^CLAUDECODE$/i,
  /^CLAUDE_CODE_(?!OAUTH_TOKEN$)/i
];
function isAllowedEnvKey(key, isVitest = process.env.VITEST === "true") {
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(key)) return false;
  }
  if (EXACT_ALLOWED_ENV_KEYS.has(key)) return true;
  if (isVitest && VITEST_TEST_MODE_KEYS.has(key)) return true;
  return false;
}
function buildSanitizedChildEnv(cwd, baseEnv = process.env, overrides) {
  const isVitest = baseEnv.VITEST === "true";
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== "string") continue;
    if (isAllowedEnvKey(key, isVitest)) {
      clean[key] = value;
    }
  }
  clean.PWD = cwd;
  if (!clean.TERM) clean.TERM = "dumb";
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (FORBIDDEN_PATTERNS.some((p) => p.test(key))) {
        throw new Error(`Refusing to pass forbidden environment variable '${key}' to CLI subprocess`);
      }
      clean[key] = value;
    }
  }
  return clean;
}

// src/main/modelFamily.ts
function inferModelFamily(model, provider) {
  const raw = (model ?? "").trim().toLowerCase();
  const leaf = raw.includes("/") ? raw.split("/").pop() : raw;
  if (leaf.startsWith("claude") || leaf === "opus" || leaf === "sonnet" || leaf === "haiku" || raw.includes("anthropic") || leaf.includes("claude-")) {
    return "anthropic";
  }
  if (leaf.startsWith("gemini") || raw.includes("google/") || leaf.includes("neon") || leaf.includes("carbon") || leaf.includes("helium") || leaf.includes("hydrogen")) {
    return "google";
  }
  if (leaf.startsWith("gpt-") || leaf.startsWith("gpt4") || leaf.startsWith("gpt5") || leaf.startsWith("gpt6") || leaf.startsWith("codex") || leaf.includes("codex") || /^o[134](?:[-_]|$)/.test(leaf) || raw.startsWith("openai/")) {
    return "openai";
  }
  if (!raw && provider) {
    if (provider === "claude-code") return "anthropic";
    if (provider === "antigravity") return "google";
    if (provider === "codex") return "openai";
  }
  return "other";
}
function resolveModelMetadata(provider, configuredModel, reportedModel) {
  const cleanReported = reportedModel?.trim() || void 0;
  const cleanConfigured = configuredModel?.trim() || void 0;
  const effective = cleanReported ?? cleanConfigured;
  if (!effective) {
    return {};
  }
  return {
    ...cleanReported ? { reportedModel: cleanReported } : {},
    ...cleanConfigured ? { configuredModel: cleanConfigured } : {},
    modelSource: cleanReported ? "reported" : "configured",
    family: inferModelFamily(effective, provider)
  };
}

// src/main/schemaValidator.ts
function validateAgainstJsonSchema(value, schema, path5 = "$") {
  const errors = [];
  checkNode(value, schema, path5, errors);
  return errors.length === 0 ? { ok: true, data: value } : { ok: false, errors };
}
function checkNode(value, schema, path5, errors) {
  if (schema === false) {
    errors.push(`${path5}: value disallowed by false schema`);
    return;
  }
  if (!schema || schema === true) return;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchOk = schema.anyOf.some((sub) => {
      const subErrs = [];
      checkNode(value, sub, path5, subErrs);
      return subErrs.length === 0;
    });
    if (!branchOk) {
      errors.push(`${path5}: did not match any branch in anyOf`);
    }
    return;
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matches = schema.oneOf.filter((sub) => {
      const subErrs = [];
      checkNode(value, sub, path5, subErrs);
      return subErrs.length === 0;
    });
    if (matches.length !== 1) {
      errors.push(`${path5}: expected to match exactly one branch in oneOf (matched ${matches.length})`);
    }
    return;
  }
  if (schema.const !== void 0 && value !== schema.const) {
    errors.push(`${path5}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path5}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
    return;
  }
  if (schema.type !== void 0) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((t) => matchesJsonType(value, t))) {
      errors.push(`${path5}: expected type ${allowedTypes.join("|")}, got ${describeType(value)}`);
      return;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path5}: string length ${value.length} is less than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path5}: string length ${value.length} exceeds maxLength ${schema.maxLength}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path5}: ${value} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path5}: ${value} exceeds maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path5}: array length ${value.length} is less than minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path5}: array length ${value.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        checkNode(value[i], schema.items, `${path5}[${i}]`, errors);
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in record) || record[reqKey] === void 0) {
          errors.push(`${path5}: missing required property '${reqKey}'`);
        }
      }
    }
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in record && record[key] !== void 0) {
        checkNode(record[key], propSchema, `${path5}.${key}`, errors);
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      const allowedKeys = new Set(Object.keys(props));
      for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
          errors.push(`${path5}: unexpected additional property '${key}'`);
        }
      }
    }
  }
}
function matchesJsonType(value, expected) {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}
function describeType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
function evaluateStructuredResult(result, req) {
  let candidate = result.structuredOutput;
  if (typeof candidate === "string") {
    const extracted = extractJsonCandidate(candidate);
    if (extracted !== void 0) {
      candidate = extracted;
    } else {
      return {
        ok: false,
        errors: ["Output was a non-JSON string; expected valid JSON matching schema."]
      };
    }
  } else if (candidate === void 0) {
    const fallbackSource = result.text ?? result.rawOutput ?? "";
    const extracted = extractJsonCandidate(fallbackSource);
    if (extracted !== void 0) {
      candidate = extracted;
    } else {
      return {
        ok: false,
        errors: ["No JSON object or array could be parsed from CLI output."]
      };
    }
  }
  if (req.jsonSchema) {
    const schemaCheck = validateAgainstJsonSchema(candidate, req.jsonSchema);
    if (!schemaCheck.ok) return schemaCheck;
  }
  if (req.validateOutput) {
    const customCheck = req.validateOutput(candidate);
    if (!customCheck.ok) return customCheck;
    if (customCheck.data !== void 0) {
      candidate = customCheck.data;
    }
  }
  return { ok: true, data: candidate };
}
function buildSchemaRepairPrompt(originalResult, errors, jsonSchema) {
  const previousText = typeof originalResult.structuredOutput === "string" ? originalResult.structuredOutput : originalResult.structuredOutput !== void 0 ? JSON.stringify(originalResult.structuredOutput, null, 2) : originalResult.text ?? originalResult.rawOutput ?? "(empty)";
  const schemaSection = jsonSchema ? `
Required JSON Schema:
\`\`\`json
${JSON.stringify(jsonSchema, null, 2)}
\`\`\`
` : "";
  return [
    "Your previous response did not pass structured JSON schema validation.",
    "Validation errors:",
    ...errors.map((e) => `- ${e}`),
    schemaSection,
    "Previous output:",
    "```",
    previousText.slice(0, 12e3),
    "```",
    "Return ONLY valid JSON that fixes every validation error above (no prose or markdown commentary outside JSON)."
  ].join("\n");
}
async function runWithSchemaValidationAndRepair(executeOnce, req, supportsSessionResume = true) {
  const first = await executeOnce(req);
  if (!req.jsonSchema && !req.validateOutput) {
    return first;
  }
  if (first.error || first.timedOut || req.signal.aborted) {
    return { ...first, structuredOutput: void 0 };
  }
  const check1 = evaluateStructuredResult(first, req);
  if (check1.ok) {
    return { ...first, structuredOutput: check1.data };
  }
  const allowRepair = req.repairStructuredOutput !== false;
  if (!allowRepair) {
    return {
      ...first,
      structuredOutput: void 0,
      error: {
        code: "tool-validation-failed",
        message: `Structured output validation failed: ${(check1.errors ?? []).join("; ")}`
      }
    };
  }
  req.onEvent({
    kind: "phase",
    phase: "validating",
    status: "start"
  });
  const repairPrompt = buildSchemaRepairPrompt(first, check1.errors ?? ["Invalid JSON"], req.jsonSchema);
  const repairReq = {
    ...req,
    prompt: repairPrompt,
    repairStructuredOutput: false,
    ...supportsSessionResume && first.sessionId ? { resumeSessionId: first.sessionId } : {}
  };
  const second = await executeOnce(repairReq);
  req.onEvent({
    kind: "phase",
    phase: "validating",
    status: "end"
  });
  const combinedDuration = first.durationMs + second.durationMs;
  const combinedTokensIn = (first.tokensIn ?? 0) + (second.tokensIn ?? 0) || void 0;
  const combinedTokensOut = (first.tokensOut ?? 0) + (second.tokensOut ?? 0) || void 0;
  const combinedCostUsd = first.costUsd !== void 0 || second.costUsd !== void 0 ? (first.costUsd ?? 0) + (second.costUsd ?? 0) : void 0;
  if (second.error || second.timedOut) {
    return {
      ...second,
      durationMs: combinedDuration,
      tokensIn: combinedTokensIn,
      tokensOut: combinedTokensOut,
      costUsd: combinedCostUsd,
      structuredOutput: void 0
    };
  }
  const check2 = evaluateStructuredResult(second, req);
  if (check2.ok) {
    return {
      ...second,
      durationMs: combinedDuration,
      tokensIn: combinedTokensIn,
      tokensOut: combinedTokensOut,
      costUsd: combinedCostUsd,
      structuredOutput: check2.data
    };
  }
  const errMsg = `Structured output failed schema validation after repair retry: ${(check2.errors ?? []).join("; ")}`;
  req.onEvent({
    kind: "error",
    code: "tool-validation-failed",
    message: errMsg,
    recoverable: false
  });
  return {
    ...second,
    durationMs: combinedDuration,
    tokensIn: combinedTokensIn,
    tokensOut: combinedTokensOut,
    costUsd: combinedCostUsd,
    structuredOutput: void 0,
    error: {
      code: "tool-validation-failed",
      message: errMsg
    }
  };
}

// src/main/runQueue.ts
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
var DEFAULT_PROVIDER_CONCURRENCY = {
  "claude-code": 2,
  antigravity: 2,
  codex: 1,
  opencode: 1,
  fake: 16
};
function getProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code === "ESRCH") return null;
  }
  if (process.platform === "win32") {
    return `pid:${pid}`;
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2e3
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}
function isProcessOwnerAlive(pid, expectedStartTime) {
  const actual = getProcessStartTime(pid);
  if (!actual) return false;
  if (!expectedStartTime) return true;
  return actual === expectedStartTime;
}
var ProviderLockManager = class {
  lockDir;
  limits;
  pollIntervalMs;
  quotaCooldownMs;
  constructor(opts = {}) {
    this.lockDir = opts.lockDir ?? path.join(os.homedir(), ".smartflows", "locks");
    this.limits = { ...DEFAULT_PROVIDER_CONCURRENCY, ...opts.concurrency ?? {} };
    this.pollIntervalMs = opts.pollIntervalMs ?? 150;
    this.quotaCooldownMs = opts.quotaCooldownMs ?? 6e4;
  }
  ensureDir() {
    fs.mkdirSync(this.lockDir, { recursive: true, mode: 448 });
    try {
      fs.chmodSync(this.lockDir, 448);
    } catch {
    }
  }
  getLimit(provider) {
    return Math.max(1, this.limits[provider] ?? 1);
  }
  slotPath(provider, slot) {
    return path.join(this.lockDir, `${provider}.slot-${slot}.lock`);
  }
  cooldownPath(provider) {
    return path.join(this.lockDir, `${provider}.cooldown.json`);
  }
  getCooldownRemainingMs(provider) {
    const file = this.cooldownPath(provider);
    if (!fs.existsSync(file)) return 0;
    try {
      const rec = JSON.parse(fs.readFileSync(file, "utf-8"));
      const remaining = rec.untilMs - Date.now();
      if (remaining <= 0) {
        fs.unlinkSync(file);
        return 0;
      }
      return remaining;
    } catch {
      return 0;
    }
  }
  recordQuotaCooldown(provider, reason, durationMs) {
    this.ensureDir();
    const rec = {
      provider,
      untilMs: Date.now() + (durationMs ?? this.quotaCooldownMs),
      reason,
      recordedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    const tmp = `${this.cooldownPath(provider)}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 384 });
    fs.renameSync(tmp, this.cooldownPath(provider));
  }
  clearQuotaCooldown(provider) {
    try {
      fs.unlinkSync(this.cooldownPath(provider));
    } catch {
    }
  }
  /**
   * Reaps any stale slot lockfiles owned by dead or recycled PIDs.
   */
  reapStaleLocks(provider) {
    if (!fs.existsSync(this.lockDir)) return 0;
    const providers = provider ? [provider] : Object.keys(this.limits);
    let reaped = 0;
    for (const p of providers) {
      const limit = this.getLimit(p);
      for (let slot = 0; slot < Math.max(limit, 8); slot++) {
        const lockFile = this.slotPath(p, slot);
        if (!fs.existsSync(lockFile)) continue;
        if (this.tryReapLockFile(lockFile)) reaped += 1;
      }
    }
    return reaped;
  }
  tryReapLockFile(lockFile) {
    try {
      const raw = fs.readFileSync(lockFile, "utf-8");
      const owner = JSON.parse(raw);
      if (!isProcessOwnerAlive(owner.pid, owner.processStartTime)) {
        fs.unlinkSync(lockFile);
        return true;
      }
      return false;
    } catch {
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > 2e3) {
          fs.unlinkSync(lockFile);
          return true;
        }
      } catch {
      }
      return false;
    }
  }
  tryAcquire(provider, runId = randomUUID()) {
    this.ensureDir();
    const limit = this.getLimit(provider);
    const myStart = getProcessStartTime(process.pid) ?? "";
    for (let slot = 0; slot < limit; slot++) {
      const lockPath = this.slotPath(provider, slot);
      const record = {
        pid: process.pid,
        processStartTime: myStart,
        runId,
        provider,
        acquiredAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      try {
        const fd = fs.openSync(lockPath, "wx", 384);
        try {
          fs.writeFileSync(fd, JSON.stringify(record, null, 2), "utf-8");
        } finally {
          fs.closeSync(fd);
        }
        let released = false;
        return {
          provider,
          slot,
          lockPath,
          runId,
          release: () => {
            if (released) return;
            released = true;
            try {
              const current = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
              if (current.runId === runId) {
                fs.unlinkSync(lockPath);
              }
            } catch {
              try {
                fs.unlinkSync(lockPath);
              } catch {
              }
            }
          }
        };
      } catch (err) {
        if (err?.code === "EEXIST") {
          if (this.tryReapLockFile(lockPath)) {
            slot -= 1;
          }
          continue;
        }
        throw err;
      }
    }
    return null;
  }
  async acquire(provider, opts) {
    const runId = opts?.runId ?? randomUUID();
    while (true) {
      if (opts?.signal?.aborted) {
        throw new Error(`Aborted while waiting for ${provider} provider lock`);
      }
      if (opts?.waitForCooldown) {
        const cooldownMs = this.getCooldownRemainingMs(provider);
        if (cooldownMs > 0) {
          await sleepWithAbort(Math.min(cooldownMs, this.pollIntervalMs * 2), opts?.signal);
          continue;
        }
      }
      const lease = this.tryAcquire(provider, runId);
      if (lease) return lease;
      await sleepWithAbort(this.pollIntervalMs, opts?.signal);
    }
  }
};
var RunQueue = class {
  locks;
  registry;
  constructor(opts) {
    this.registry = opts.registry;
    this.locks = new ProviderLockManager(opts);
  }
  async enqueue(providerId, req, opts) {
    if (opts?.honorCooldown !== false) {
      const remaining = this.locks.getCooldownRemainingMs(providerId);
      if (remaining > 0) {
        const secs = Math.ceil(remaining / 1e3);
        return {
          exitCode: -1,
          durationMs: 0,
          error: {
            code: "quota-exceeded",
            message: `Provider '${providerId}' is in quota cooldown for another ${secs}s.`
          }
        };
      }
    }
    let lease;
    try {
      lease = await this.locks.acquire(providerId, {
        signal: req.signal,
        runId: opts?.runId
      });
    } catch (err) {
      return {
        exitCode: -1,
        durationMs: 0,
        error: {
          code: "cancelled",
          message: err?.message ?? `Cancelled waiting for ${providerId} lock`
        }
      };
    }
    try {
      const result = await this.registry.get(providerId).run(req);
      if (result.error?.code === "quota-exceeded") {
        this.locks.recordQuotaCooldown(providerId, result.error.message);
      }
      return result;
    } finally {
      lease.release();
    }
  }
};
function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// src/main/detection.ts
import { spawn } from "child_process";
import { existsSync } from "fs";
import { tmpdir } from "os";
var ANSI_AND_SPINNER = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]|\\r|[\\u2800-\\u28FF]`,
  "g"
);
function stripTerminalNoise(raw) {
  return raw.replace(ANSI_AND_SPINNER, "").trim();
}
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
async function runProbeCommand(binary, args, timeoutMs = 5e3) {
  return new Promise((resolve) => {
    const probeCwd = tmpdir();
    const env = buildSanitizedChildEnv(probeCwd);
    const proc = spawn(binary, args, {
      cwd: probeCwd,
      env,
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
      resolve({ exitCode: null, stdout: "", stderr: "", combined: "" });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const cleanOut = stripTerminalNoise(stdout);
      const cleanErr = stripTerminalNoise(stderr);
      resolve({
        exitCode: code,
        stdout: cleanOut,
        stderr: cleanErr,
        combined: [cleanOut, cleanErr].filter(Boolean).join("\n").trim()
      });
    });
  });
}
async function probeVersion(opts) {
  const res = await runProbeCommand(opts.binary, opts.args ?? ["--version"], opts.timeoutMs ?? 5e3);
  const firstLine = res.combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
  const version = firstLine ? extractSemver(firstLine) : void 0;
  return {
    ok: res.exitCode === 0 || !!version,
    raw: firstLine,
    version,
    exitCode: res.exitCode
  };
}
function parseClaudeAuthOutput(raw) {
  const trimmed = stripTerminalNoise(raw);
  if (!trimmed) return { authStatus: "unknown", authMethod: "unknown" };
  try {
    const json = JSON.parse(trimmed);
    if (!json || typeof json !== "object" || typeof json.loggedIn !== "boolean") {
      return { authStatus: "unknown", authMethod: "unknown" };
    }
    if (!json.loggedIn) {
      return {
        authStatus: "missing",
        authMethod: "none",
        authDetail: "Not logged in to Claude Code (`claude login`)."
      };
    }
    const methodRaw = String(json.authMethod ?? "");
    const isSubscription = methodRaw === "claude.ai" || methodRaw === "oauth" || json.storedClaudeAiLogin === true;
    const authMethod = isSubscription ? "subscription" : methodRaw.toLowerCase().includes("api") ? "api-key" : "oauth";
    const tier = typeof json.planTier === "string" ? json.planTier : typeof json.subscriptionType === "string" ? json.subscriptionType : void 0;
    const loginExpiresAt = typeof json.loginExpiresAt === "string" ? json.loginExpiresAt : void 0;
    const accountEmail = typeof json.email === "string" ? json.email : void 0;
    return {
      authStatus: "ok",
      authMethod,
      ...tier ? { subscriptionTier: tier } : {},
      ...loginExpiresAt ? { loginExpiresAt } : {},
      ...accountEmail ? { accountEmail } : {},
      authDetail: isSubscription ? `Signed in via ${methodRaw || "claude.ai"}${tier ? ` (${tier})` : ""}` : `Authenticated via ${methodRaw || "non-subscription method"}`
    };
  } catch {
    return { authStatus: "unknown", authMethod: "unknown" };
  }
}
async function probeClaudeAuth(binary) {
  const res = await runProbeCommand(binary, ["auth", "status", "--json"], 4e3);
  return parseClaudeAuthOutput(res.stdout || res.combined);
}
function parseAntigravityAuthOutput(raw, exitCode) {
  const clean = stripTerminalNoise(raw);
  if (!clean) return { authStatus: "unknown", authMethod: "unknown" };
  if (/not signed in|not logged in|please sign in|logged out|unauthenticated/i.test(clean)) {
    return {
      authStatus: "missing",
      authMethod: "none",
      authDetail: "Not signed in to Antigravity CLI (`agy login`)."
    };
  }
  const signedInMatch = /(?:^|\s)Signed in(?:\s+as\s+([^\s(]+))?(?:\s*\(([^)]+)\))?/i.exec(clean);
  if (signedInMatch) {
    const email = signedInMatch[1];
    const mechanism = signedInMatch[2] ?? "Google OAuth";
    const isApiKey = /api[\s_-]*key/i.test(mechanism);
    return {
      authStatus: "ok",
      authMethod: isApiKey ? "api-key" : "subscription",
      ...email ? { accountEmail: email } : {},
      authDetail: clean.split(/\r?\n/).find((l) => /signed in/i.test(l))?.trim() ?? clean
    };
  }
  if (exitCode !== null && exitCode !== 0 && /login|auth/i.test(clean)) {
    return {
      authStatus: "missing",
      authMethod: "none",
      authDetail: clean
    };
  }
  return { authStatus: "unknown", authMethod: "unknown" };
}
async function probeAntigravityAuth(binary) {
  const res = await runProbeCommand(binary, ["login", "--status"], 4e3);
  return parseAntigravityAuthOutput(res.combined, res.exitCode);
}
async function probeAntigravityUsage(binary) {
  const res = await runProbeCommand(binary, ["usage", "--json"], 4500);
  if (res.exitCode !== 0 || !res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return res.stdout;
  }
}
function parseCodexAuthOutput(raw) {
  const clean = stripTerminalNoise(raw);
  if (!clean) return { authStatus: "unknown", authMethod: "unknown" };
  if (/not logged in|logged out|no active login|unauthenticated/i.test(clean)) {
    return {
      authStatus: "missing",
      authMethod: "none",
      authDetail: "Not logged in to Codex CLI (`codex login`)."
    };
  }
  if (/api[\s_-]*key/i.test(clean) && !/chatgpt|subscription|oauth/i.test(clean)) {
    return {
      authStatus: "ok",
      authMethod: "api-key",
      authDetail: clean
    };
  }
  if (/logged in|signed in|chatgpt|oauth|authenticated/i.test(clean)) {
    return {
      authStatus: "ok",
      authMethod: "subscription",
      authDetail: clean
    };
  }
  return { authStatus: "unknown", authMethod: "unknown" };
}
async function probeCodexAuth(binary) {
  const res = await runProbeCommand(binary, ["login", "status"], 4e3);
  return parseCodexAuthOutput(res.combined);
}
var OPENCODE_SUBSCRIPTION_LABEL_TO_PREFIX = [
  { match: /^opencode\s+go$/i, prefix: "opencode-go", alwaysSubscription: true },
  { match: /^github\s+copilot/i, prefix: "github-copilot", alwaysSubscription: true },
  { match: /^chatgpt/i, prefix: "openai", alwaysSubscription: true },
  { match: /^openai$/i, prefix: "openai" },
  { match: /^anthropic$/i, prefix: "anthropic" },
  { match: /^gemini|^google/i, prefix: "google" },
  { match: /^groq$/i, prefix: "groq" },
  { match: /^cerebras$/i, prefix: "cerebras" },
  { match: /^nvidia$/i, prefix: "nvidia" },
  { match: /^openrouter$/i, prefix: "openrouter" }
];
function parseOpenCodeAuthOutput(raw) {
  const clean = stripTerminalNoise(raw);
  if (!clean) return { authStatus: "unknown", authMethod: "unknown" };
  const lines = clean.split(/\r?\n/).map((l) => l.replace(/[│┌┐└┘├┤┬┴┼╭╮╯╰─]/g, " ").trim()).filter(Boolean);
  const entries = [];
  for (const line of lines) {
    const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length < 2) continue;
    const label = cols[0];
    const kindCol = cols[1];
    const statusCol = cols[2];
    if (!/api\s*key|oauth|token|stored|subscription/i.test(`${kindCol} ${statusCol ?? ""}`)) {
      continue;
    }
    const mapped = OPENCODE_SUBSCRIPTION_LABEL_TO_PREFIX.find((m) => m.match.test(label));
    const prefix = mapped?.prefix ?? label.toLowerCase().replace(/\s+/g, "-");
    const isOAuth = /oauth/i.test(kindCol);
    const authType = mapped?.alwaysSubscription ? "subscription" : isOAuth ? "oauth" : "api-key";
    entries.push({
      providerLabel: label,
      providerPrefix: prefix,
      authType,
      ...statusCol ? { status: statusCol } : {}
    });
  }
  if (entries.length === 0) {
    if (/no credentials|no providers|empty|not authenticated/i.test(clean)) {
      return {
        authStatus: "missing",
        authMethod: "none",
        openCodeProviders: [],
        authDetail: "No credentials configured in OpenCode (`opencode auth login`)."
      };
    }
    return { authStatus: "unknown", authMethod: "unknown" };
  }
  const hasSub = entries.some((e) => e.authType === "subscription" || e.authType === "oauth");
  return {
    authStatus: "ok",
    authMethod: hasSub ? "subscription" : "api-key",
    openCodeProviders: entries,
    authDetail: entries.map((e) => `${e.providerLabel} (${e.authType})`).join(", ")
  };
}
async function probeOpenCodeAuth(binary) {
  const res = await runProbeCommand(binary, ["auth", "list"], 4e3);
  return parseOpenCodeAuthOutput(res.combined);
}
function verifyOpenCodeModelSubscription(detection, modelId) {
  if (!modelId || !modelId.includes("/")) {
    return {
      allowed: false,
      reason: `OpenCode agent must specify an explicit '<provider>/<model>' string (got '${modelId ?? "(empty)"}').`
    };
  }
  const prefix = modelId.split("/")[0].toLowerCase();
  const modelLeaf = modelId.slice(prefix.length + 1).toLowerCase();
  if (prefix === "opencode" && (modelLeaf.endsWith("-free") || modelLeaf === "big-pickle")) {
    return {
      allowed: true,
      reason: `Verified built-in free OpenCode model '${modelId}' (zero API-key billing).`
    };
  }
  const providers = detection.openCodeProviders ?? [];
  if (providers.length === 0) {
    if (prefix === "opencode-go" || prefix === "github-copilot") {
      return {
        allowed: detection.authStatus !== "missing",
        reason: detection.authStatus === "missing" ? `OpenCode has no stored login for '${prefix}'.` : `Allowed subscription prefix '${prefix}' (provider list unavailable).`
      };
    }
    return {
      allowed: false,
      reason: `Cannot verify subscription auth for OpenCode provider '${prefix}'.`
    };
  }
  const match = providers.find((p) => p.providerPrefix.toLowerCase() === prefix);
  if (!match) {
    return {
      allowed: false,
      reason: `OpenCode provider '${prefix}' is not authenticated in \`opencode auth list\`.`
    };
  }
  if (match.authType === "subscription" || match.authType === "oauth") {
    return {
      allowed: true,
      reason: `Verified OpenCode subscription provider '${match.providerLabel}' (${match.authType}).`
    };
  }
  return {
    allowed: false,
    reason: `OpenCode provider '${match.providerLabel}' (${prefix}/*) uses a stored pay-per-token API key, which violates SmartFlows subscription-only policy.`
  };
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
  active = /* @__PURE__ */ new Set();
  spawn(opts, handlers = {}) {
    const env = buildSanitizedChildEnv(opts.cwd, process.env, opts.env);
    const useProcessGroup = process.platform !== "win32";
    const child = spawn2(opts.binary, opts.args, {
      cwd: opts.cwd,
      env,
      detached: useProcessGroup,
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
          if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
            try {
              process.kill(-child.pid, step.signal);
            } catch {
            }
          }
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
    this.active.add(managed);
    void exitPromise.then(() => {
      this.active.delete(managed);
    });
    return managed;
  }
  /**
   * Cancel every active subprocess managed by this instance.
   */
  async cancelCurrent() {
    await this.cancelAll();
  }
  async cancelAll() {
    await Promise.all([...this.active].map((m) => m.cancel()));
  }
  hasActive() {
    return this.active.size > 0;
  }
  activeCount() {
    return this.active.size;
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
import { randomUUID as randomUUID2 } from "crypto";
import { chmod, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir as tmpdir2 } from "os";
import { join } from "path";

// src/main/streamParsers/antigravity-events.ts
function createAntigravityParseContext() {
  return { toolNames: /* @__PURE__ */ new Map(), deltaTexts: [] };
}
var AGY_QUOTA_TEXT = /usage limit|rate limit|quota|too many requests|resource_exhausted|429|credits exhausted/i;
var AGY_AUTH_TEXT = /not signed in|not logged in|please sign in|unauthenticated|unauthorized|401|login required|oauth.*expired/i;
function classifyAntigravityError(message) {
  if (AGY_QUOTA_TEXT.test(message)) {
    return { code: "quota-exceeded", message };
  }
  if (AGY_AUTH_TEXT.test(message)) {
    return { code: "provider-not-authenticated", message };
  }
  return { code: "unknown", message };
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
  if (ctx) {
    if (typeof obj.conversation_id === "string" && obj.conversation_id) {
      ctx.conversationId = obj.conversation_id;
    }
    if (typeof obj.model === "string" && obj.model) {
      ctx.reportedModel = obj.model;
    }
  }
  if (typeof obj.error === "string") {
    const classified = classifyAntigravityError(obj.error);
    if (ctx) ctx.error = classified;
    return {
      events: [
        {
          kind: "error",
          code: classified.code,
          message: obj.error,
          recoverable: false
        }
      ]
    };
  }
  const eventType = typeof obj.event === "string" ? obj.event : "";
  switch (eventType) {
    case "init": {
      const initObj = obj.init;
      if (ctx && initObj && typeof initObj === "object") {
        if (typeof initObj.conversation_id === "string") ctx.conversationId = initObj.conversation_id;
        if (typeof initObj.model === "string") ctx.reportedModel = initObj.model;
      }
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
      if (ctx && conversationId) ctx.conversationId = conversationId;
      if (ctx && typeof stepUpdate.model === "string" && stepUpdate.model) {
        ctx.reportedModel = stepUpdate.model;
      }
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
          ctx?.deltaTexts.push(textDelta);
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
      if (ctx) {
        if (typeof result.conversation_id === "string" && result.conversation_id) {
          ctx.conversationId = result.conversation_id;
        }
        if (typeof result.model === "string" && result.model) {
          ctx.reportedModel = result.model;
        }
        if (result.structured_output !== void 0) {
          ctx.structuredOutput = result.structured_output;
        }
      }
      const events = [];
      const status = typeof result.status === "string" ? result.status : "";
      const responseText = typeof result.response === "string" ? result.response : typeof result.text === "string" ? result.text : "";
      const isFailed = Boolean(status && status !== "SUCCESS");
      if (responseText && !isFailed && ctx) {
        ctx.finalText = responseText;
      }
      if (responseText) {
        events.push({
          kind: "message",
          role: "assistant",
          text: responseText,
          markdown: true,
          final: true
        });
      }
      if (isFailed) {
        const errorMsg = typeof result.error_message === "string" ? result.error_message : typeof result.error === "string" ? result.error : responseText || `Antigravity run completed with status: ${status}`;
        const classified = classifyAntigravityError(errorMsg);
        if (ctx) ctx.error = classified;
        events.push({
          kind: "error",
          code: classified.code,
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
var INSTALL_HINT = `Install Antigravity CLI from ${DOCS_URL} and run \`agy login\` to authenticate.`;
var CAPABILITIES = {
  mcp: true,
  streamJson: true,
  abortSignal: true
};
var READ_ONLY_COMMANDS = [
  "cat",
  "find",
  "git grep",
  "git ls-files",
  "grep",
  "head",
  "ls",
  "rg",
  "tail",
  "wc"
];
function buildAntigravityArgs(req, promptFile) {
  const isJsonMode = req.outputMode === "json";
  const mode = req.mode ?? "read-only";
  const args = [
    "--output-format",
    isJsonMode ? "json" : "stream-json",
    "--no-server",
    "--disable-slash-commands"
  ];
  if (mode === "read-only") {
    args.push("--mode", "plan", "--sandbox");
    args.push(
      "--settings",
      JSON.stringify({ permissions: { allow: READ_ONLY_COMMANDS.map((c) => `command(${c})`) } })
    );
  } else {
    if (req.dangerousSkipPermissions) {
      args.push("--mode", "auto", "--dangerously-skip-permissions");
    } else {
      args.push("--mode", "accept-edits", "--sandbox");
    }
  }
  if (req.jsonSchema) {
    args.push("--json-schema", JSON.stringify(req.jsonSchema));
  }
  if (req.model) args.push("--model", req.model);
  if (req.effort) args.push("--effort", req.effort);
  if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
  const readOnlyNote = mode === "read-only" ? `This is a read-only session. The only shell commands permitted are: ${READ_ONLY_COMMANDS.join(", ")}. Any other command, output redirection or sandbox bypass is denied and ends the session without an answer. ` : "";
  args.push("-p", `${readOnlyNote}Please read and follow the instructions in ${promptFile}`);
  return args;
}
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
    const [probe, auth] = await Promise.all([
      probeVersion({ binary }),
      probeAntigravityAuth(binary)
    ]);
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      ...auth,
      versionTooOld,
      minimumVersion: MINIMUM_VERSION,
      installHint: versionTooOld ? `Antigravity CLI ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION}. Update and retry.` : auth.authStatus === "missing" ? "Run `agy login` to sign in with your Google subscription." : void 0,
      docsUrl: DOCS_URL,
      installUrl: INSTALL_URL
    };
  }
  startRun(req) {
    const runId = randomUUID2();
    const runAbort = new AbortController();
    const onParentAbort = () => runAbort.abort();
    if (req.signal.aborted) runAbort.abort();
    else req.signal.addEventListener("abort", onParentAbort, { once: true });
    const result = this.run({ ...req, signal: runAbort.signal }).finally(() => {
      req.signal.removeEventListener("abort", onParentAbort);
    });
    return {
      runId,
      result,
      cancel: async () => {
        runAbort.abort();
      }
    };
  }
  async run(req) {
    return runWithSchemaValidationAndRepair((r) => this.executeOnce(r), req, true);
  }
  async executeOnce(req) {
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
    if (detection.authStatus === "missing") {
      const error2 = {
        code: "provider-not-authenticated",
        message: detection.authDetail ?? "Antigravity CLI is not signed in. Run `agy login`."
      };
      req.onEvent({
        kind: "error",
        code: error2.code,
        message: error2.message,
        recoverable: false,
        hint: "Run `agy login` to sign in."
      });
      return { exitCode: -1, durationMs: Date.now() - started, error: error2 };
    }
    const composedPrompt = req.systemPrompt ? `${req.systemPrompt}

---

${req.prompt}` : req.prompt;
    const privateTmpDir = await mkdtemp(join(tmpdir2(), "cli-agents-agy-"));
    await chmod(privateTmpDir, 448).catch(() => {
    });
    const promptFile = join(privateTmpDir, "prompt.txt");
    await writeFile(promptFile, composedPrompt, { encoding: "utf-8", mode: 384 });
    const isJsonMode = req.outputMode === "json";
    const args = buildAntigravityArgs(req, promptFile);
    req.onEvent({
      kind: "session-start",
      provider: "antigravity",
      model: req.model,
      cwd: req.cwd
    });
    let tokensIn = 0;
    let tokensOut = 0;
    let structuredOutput;
    let text;
    let error;
    let sessionId;
    let reportedModel;
    let rawStdout = "";
    let rawStderr = "";
    const unparsedLines = [];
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
          rawStdout += line + "\n";
          const parsed = parseAntigravityStreamJsonLine(line, parseCtx);
          if (parsed.unparseable) {
            if (line.trim()) {
              unparsedLines.push(line);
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
          rawStderr += line + "\n";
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
      const { code, timedOut } = await managed.exit;
      const durationMs = Date.now() - started;
      if (isJsonMode && rawStdout.trim()) {
        try {
          const json = JSON.parse(rawStdout.trim());
          const root = json.result && typeof json.result === "object" ? json.result : json;
          if (typeof root.conversation_id === "string") sessionId = root.conversation_id;
          else if (typeof json.conversation_id === "string") sessionId = json.conversation_id;
          if (typeof root.model === "string") reportedModel = root.model;
          else if (typeof json.model === "string") reportedModel = json.model;
          const status = typeof root.status === "string" ? root.status : "";
          if (status && status !== "SUCCESS") {
            const errText = typeof root.error_message === "string" ? root.error_message : typeof root.error === "string" ? root.error : typeof json.error === "string" ? json.error : `Antigravity run completed with status: ${status}`;
            error = classifyAntigravityError(errText);
          } else if (typeof json.error === "string") {
            error = classifyAntigravityError(json.error);
          }
          if (!error) {
            if (typeof root.response === "string") text = root.response;
            else if (typeof json.response === "string") text = json.response;
            if (root.structured_output !== void 0) {
              structuredOutput = root.structured_output;
            } else if (json.structured_output !== void 0) {
              structuredOutput = json.structured_output;
            } else if (text) {
              const extracted = extractJsonCandidate(text);
              structuredOutput = extracted !== void 0 ? extracted : text;
            }
          }
          const usage = root.usage ?? json.usage;
          if (usage) {
            tokensIn = usage.input_tokens ?? 0;
            tokensOut = usage.output_tokens ?? 0;
          }
        } catch {
          for (const ln of rawStdout.split(/\r?\n/)) {
            parseAntigravityStreamJsonLine(ln, parseCtx);
          }
          sessionId = parseCtx.conversationId;
          reportedModel = parseCtx.reportedModel;
          error = parseCtx.error;
          text = parseCtx.finalText ?? (parseCtx.deltaTexts.join("") || void 0);
          if (text && !error) {
            structuredOutput = extractJsonCandidate(text) ?? text;
          }
        }
      } else if (!isJsonMode) {
        sessionId = parseCtx.conversationId;
        reportedModel = parseCtx.reportedModel;
        error = parseCtx.error;
        text = parseCtx.finalText ?? (parseCtx.deltaTexts.length > 0 ? parseCtx.deltaTexts.join("") : unparsedLines.length > 0 ? unparsedLines.join("\n") : void 0);
        if (parseCtx.structuredOutput !== void 0) {
          structuredOutput = parseCtx.structuredOutput;
          if (!text) {
            text = typeof structuredOutput === "string" ? structuredOutput : JSON.stringify(structuredOutput);
          }
        } else if (req.jsonSchema && text && !error) {
          const extracted = extractJsonCandidate(text);
          structuredOutput = extracted !== void 0 ? extracted : text;
        }
      }
      if (!error && code !== 0) {
        const msg = rawStderr.trim() || `Antigravity CLI exited with code ${code}`;
        error = classifyAntigravityError(msg);
      }
      if (timedOut) {
        const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
        error = {
          code: "cancelled",
          message: `Antigravity CLI session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
        };
        structuredOutput = void 0;
      }
      const modelMeta = resolveModelMetadata("antigravity", req.model, reportedModel);
      req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: tokensIn || void 0,
        tokensOut: tokensOut || void 0,
        ...text !== void 0 ? { text } : {},
        structuredOutput,
        rawOutput: rawStdout,
        ...modelMeta,
        ...error ? { error } : {},
        ...sessionId ? { sessionId } : {},
        ...timedOut ? { timedOut } : {}
      };
    } finally {
      await rm(privateTmpDir, { recursive: true, force: true }).catch(() => {
      });
    }
  }
  async cancel() {
    await this.procs.cancelAll();
  }
};

// src/main/providers/claude-code.ts
import { randomUUID as randomUUID3 } from "crypto";

// src/main/streamParsers/stream-json.ts
function createStreamParseContext() {
  return { toolNames: /* @__PURE__ */ new Map(), assistantChunks: [] };
}
var IGNORED_TYPES = /* @__PURE__ */ new Set([
  "rate_limit_event",
  "stream_event",
  "control_request",
  "control_response",
  "summary"
]);
var QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota|too many requests/i;
var AUTH_TEXT = /not logged in|please run `?(?:claude )?login|authentication failed|unauthorized|invalid oauth|401/i;
function classifyClaudeStreamError(subtype, message, apiStatus) {
  const s = typeof subtype === "string" ? subtype : "";
  if (s.includes("max_turns") || s.includes("max_tokens")) return "context-overflow";
  if (apiStatus === 429 || QUOTA_TEXT.test(message)) return "quota-exceeded";
  if (s.includes("rate")) return "rate-limited";
  if (apiStatus === 401 || AUTH_TEXT.test(message)) return "provider-not-authenticated";
  return "unknown";
}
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
  if (ctx) {
    if (typeof evt.session_id === "string" && evt.session_id) {
      ctx.sessionId = evt.session_id;
    }
    if (typeof evt.model === "string" && evt.model) {
      ctx.reportedModel = evt.model;
    }
  }
  if (IGNORED_TYPES.has(type)) return { events: [] };
  switch (type) {
    case "system": {
      if (typeof evt.error === "string") {
        const err = { code: "subprocess-crashed", message: String(evt.error) };
        if (ctx) ctx.error = err;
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
      if (ctx && evt.message && typeof evt.message === "object" && typeof evt.message.model === "string") {
        ctx.reportedModel = evt.message.model;
      }
      const envelope = evt.message ?? evt.content ?? evt.text;
      const blocks = contentBlocks(envelope);
      if (blocks) {
        const evs = assistantBlockEvents(blocks, ctx);
        for (const e of evs) {
          if (e.kind === "message" && e.role === "assistant") ctx?.assistantChunks.push(e.text);
        }
        return { events: evs };
      }
      const text = extractText(envelope);
      if (!text) return { events: [] };
      ctx?.assistantChunks.push(text);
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
      const isErr = evt.is_error === true || typeof evt.subtype === "string" && evt.subtype !== "success";
      if (ctx) {
        if (evt.structured_output !== void 0) {
          ctx.structuredOutput = evt.structured_output;
        }
        if (!ctx.reportedModel && evt.modelUsage && typeof evt.modelUsage === "object") {
          const models = Object.keys(evt.modelUsage);
          if (models.length > 0) ctx.reportedModel = models[0];
        }
      }
      if (text && !isErr && ctx) {
        ctx.finalText = text;
      }
      if (text) {
        events.push({ kind: "message", role: "assistant", text, markdown: true, final: true });
      }
      if (isErr) {
        const apiStatus = typeof evt.api_error_status === "number" ? evt.api_error_status : void 0;
        const msg = text || `Claude Code ended with "${String(evt.subtype ?? "error")}"`;
        const code = classifyClaudeStreamError(evt.subtype, msg, apiStatus);
        if (ctx) {
          ctx.error = { code, message: msg, ...apiStatus !== void 0 ? { status: apiStatus } : {} };
        }
        events.push({
          kind: "error",
          code,
          message: msg,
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
      const code = classifyClaudeStreamError(void 0, message);
      if (ctx) ctx.error = { code, message };
      return {
        events: [{ kind: "error", code, message, recoverable: false }]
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
var READ_ONLY_TOOLS = ["Read", "Glob", "Grep"];
function prepareClaudeJsonSchema(rawSchema) {
  const schema = { ...rawSchema };
  if (schema.$schema && typeof schema.$schema === "string" && schema.$schema.includes("2020-12")) {
    schema.$schema = "http://json-schema.org/draft-07/schema#";
  }
  return schema;
}
function buildClaudeArgs(req, opts) {
  const isJsonMode = req.outputMode === "json";
  const mode = req.mode ?? "read-only";
  const args = [
    "--print",
    "--output-format",
    isJsonMode ? "json" : "stream-json",
    "--verbose"
  ];
  if (mode === "read-only") {
    const tools = (req.allowedTools && req.allowedTools.length > 0 ? req.allowedTools : READ_ONLY_TOOLS).join(",");
    args.push(
      "--tools",
      tools,
      "--allowedTools",
      tools,
      "--permission-mode",
      opts?.permissionModeOverride ?? "dontAsk",
      "--strict-mcp-config"
    );
  } else {
    if (req.dangerousSkipPermissions) {
      args.push("--dangerously-skip-permissions");
    } else {
      args.push("--permission-mode", opts?.permissionModeOverride ?? "acceptEdits");
    }
    if (req.allowedTools && req.allowedTools.length > 0) {
      args.push("--allowedTools", req.allowedTools.join(","));
    }
  }
  if (req.jsonSchema) {
    const schema = prepareClaudeJsonSchema(req.jsonSchema);
    args.push("--json-schema", JSON.stringify(schema));
  }
  if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
  if (req.model) args.push("--model", req.model);
  if (req.effort) args.push("--effort", req.effort);
  if (req.systemPrompt) args.push("--system-prompt", req.systemPrompt);
  return args;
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
    const [probe, auth] = await Promise.all([
      probeVersion({ binary }),
      probeClaudeAuth(binary)
    ]);
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION2);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      ...auth,
      versionTooOld,
      minimumVersion: MINIMUM_VERSION2,
      installHint: versionTooOld ? `Claude Code ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION2}. Run \`npm install -g @anthropic-ai/claude-code\` to upgrade.` : auth.authStatus === "missing" ? "Run `claude login` to sign in with your Claude subscription." : void 0,
      docsUrl: DOCS_URL2,
      installUrl: INSTALL_URL2
    };
  }
  startRun(req) {
    const runId = randomUUID3();
    const runAbort = new AbortController();
    const onParentAbort = () => runAbort.abort();
    if (req.signal.aborted) runAbort.abort();
    else req.signal.addEventListener("abort", onParentAbort, { once: true });
    const result = this.run({ ...req, signal: runAbort.signal }).finally(() => {
      req.signal.removeEventListener("abort", onParentAbort);
    });
    return {
      runId,
      result,
      cancel: async () => {
        runAbort.abort();
      }
    };
  }
  async run(req) {
    return runWithSchemaValidationAndRepair((r) => this.executeOnce(r), req, true);
  }
  async executeOnce(req, permissionModeOverride) {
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
    if (detection.authStatus === "missing") {
      const error2 = {
        code: "provider-not-authenticated",
        message: detection.authDetail ?? "Claude Code is not signed in. Run `claude login`."
      };
      req.onEvent({
        kind: "error",
        code: error2.code,
        message: error2.message,
        recoverable: false,
        hint: "Run `claude login` to sign in."
      });
      return { exitCode: -1, durationMs: Date.now() - started, error: error2 };
    }
    const isJsonMode = req.outputMode === "json";
    const args = buildClaudeArgs(req, { permissionModeOverride });
    req.onEvent({ kind: "session-start", provider: "claude-code", model: req.model, cwd: req.cwd });
    let unparseableHits = 0;
    let warnedFallback = false;
    let warnedSchemaDrift = false;
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd;
    let structuredOutput;
    let text;
    let error;
    let sessionId;
    let reportedModel;
    let rawStdout = "";
    let rawStderr = "";
    const fallbackLines = [];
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
            fallbackLines.push(line);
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
              if (ev.usd !== void 0) costUsd = ev.usd;
            }
            req.onEvent(ev);
          }
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          rawStderr += line + "\n";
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
      text = parsed.rawResultText ?? (parsed.structuredOutput !== void 0 ? typeof parsed.structuredOutput === "string" ? parsed.structuredOutput : JSON.stringify(parsed.structuredOutput) : void 0);
      error = parsed.error;
      sessionId = parsed.sessionId;
      reportedModel = parsed.reportedModel;
      if (parsed.costUsd !== void 0) costUsd = parsed.costUsd;
      if (parsed.tokensIn !== void 0) tokensIn = parsed.tokensIn;
      if (parsed.tokensOut !== void 0) tokensOut = parsed.tokensOut;
    } else if (!isJsonMode) {
      sessionId = parseCtx.sessionId;
      reportedModel = parseCtx.reportedModel;
      error = parseCtx.error;
      text = parseCtx.finalText ?? (parseCtx.assistantChunks.length > 0 ? parseCtx.assistantChunks.join("\n") : fallbackLines.length > 0 ? fallbackLines.join("\n") : void 0);
      if (parseCtx.structuredOutput !== void 0) {
        structuredOutput = parseCtx.structuredOutput;
        if (!text) {
          text = typeof structuredOutput === "string" ? structuredOutput : JSON.stringify(structuredOutput);
        }
      } else if (req.jsonSchema && text && !error) {
        const extracted = extractJsonCandidate(text);
        structuredOutput = extracted !== void 0 ? extracted : text;
      }
    }
    if ((req.mode ?? "read-only") === "read-only" && !permissionModeOverride && !timedOut && !req.signal.aborted && !text && structuredOutput === void 0 && /permission.*plan|plan mode/i.test(`${error?.message ?? ""}
${rawStderr}`)) {
      return this.executeOnce(req, "dontAsk");
    }
    if (!error && code !== 0 && rawStderr.trim()) {
      error = classifyClaudeResultError({ is_error: true, result: rawStderr.trim() });
    }
    if (timedOut) {
      const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
      error = {
        code: "cancelled",
        message: `Claude Code session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
      };
      structuredOutput = void 0;
    }
    const modelMeta = resolveModelMetadata("claude-code", req.model, reportedModel);
    req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
    return {
      exitCode: code ?? -1,
      durationMs,
      tokensIn: tokensIn || void 0,
      tokensOut: tokensOut || void 0,
      costUsd,
      ...text !== void 0 ? { text } : {},
      structuredOutput,
      rawOutput: rawStdout,
      ...modelMeta,
      ...error ? { error } : {},
      ...sessionId ? { sessionId } : {},
      ...timedOut ? { timedOut } : {}
    };
  }
  async cancel() {
    await this.procs.cancelAll();
  }
};
var QUOTA_TEXT2 = /session limit|usage limit|weekly limit|rate limit|quota/i;
var AUTH_TEXT2 = /not logged in|please run `?(?:claude )?login|authentication failed|unauthorized|invalid api key|invalid oauth/i;
function classifyClaudeResultError(json) {
  const status = typeof json.api_error_status === "number" ? json.api_error_status : void 0;
  const text = typeof json.result === "string" && json.result.trim() ? json.result.trim() : `Claude Code session failed (${json.subtype ?? json.terminal_reason ?? "unknown error"})`;
  const quota = status === 429 || QUOTA_TEXT2.test(text);
  const unauth = !quota && (status === 401 || AUTH_TEXT2.test(text));
  return {
    code: quota ? "quota-exceeded" : unauth ? "provider-not-authenticated" : "unknown",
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
  const initModel = Array.isArray(json) ? json.find((e) => typeof e?.model === "string")?.model ?? [...json].reverse().find((e) => typeof e?.message?.model === "string")?.message?.model : void 0;
  if (Array.isArray(json)) {
    json = [...json].reverse().find((e) => e && typeof e === "object" && e.type === "result");
    if (!json) {
      return {
        ...sessionId ? { sessionId } : {},
        ...initModel ? { reportedModel: initModel } : {}
      };
    }
  }
  if (!json || typeof json !== "object") return {};
  const usageModels = json.modelUsage && typeof json.modelUsage === "object" ? Object.keys(json.modelUsage) : [];
  const reportedModel = typeof json.model === "string" ? json.model : initModel ?? (usageModels.length > 0 ? usageModels[0] : void 0);
  const out = {
    ...sessionId ? { sessionId } : {},
    ...reportedModel ? { reportedModel } : {}
  };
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
import { randomUUID as randomUUID4 } from "crypto";
import fs2 from "fs";
import os2 from "os";
import path2 from "path";

// src/main/streamParsers/codex-events.ts
function createCodexParseContext() {
  return { tokensIn: 0, tokensOut: 0 };
}
var QUOTA_TEXT3 = /usage limit|rate limit|quota|too many requests|429/i;
var AUTH_TEXT3 = /not logged in|unauthenticated|unauthorized|401|authentication|codex login|missing credentials/i;
function classifyCodexError(message) {
  if (QUOTA_TEXT3.test(message)) {
    return { code: "quota-exceeded", message };
  }
  if (AUTH_TEXT3.test(message)) {
    return { code: "provider-not-authenticated", message };
  }
  return { code: "unknown", message };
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
  if (typeof json.model === "string" && json.model) {
    ctx.reportedModel = json.model;
  }
  switch (json.type) {
    case "thread.started":
    case "session.configured":
      if (typeof json.thread_id === "string") ctx.threadId = json.thread_id;
      return { events: [] };
    case "item.completed":
    case "item.updated":
    case "item.started": {
      const item = json.item ?? {};
      if (item.type === "agent_message" && typeof item.text === "string") {
        if (json.type === "item.completed") ctx.lastMessage = item.text;
        return { events: [{ kind: "message", role: "assistant", text: item.text, markdown: true }] };
      }
      if (item.type === "reasoning" && typeof item.text === "string") {
        return { events: [{ kind: "thinking", text: item.text }] };
      }
      if ((item.type === "command_execution" || item.type === "mcp_tool_call" || item.type === "file_change") && json.type === "item.started") {
        const id = String(item.id ?? `codex-${Date.now()}`);
        const tool = String(item.tool ?? item.type);
        return {
          events: [
            {
              kind: "tool-call",
              id,
              tool,
              input: item.command ? { command: item.command } : item.arguments ?? item
            }
          ]
        };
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
        events: [
          {
            kind: "error",
            code: ctx.error.code,
            message,
            recoverable: ctx.error.code !== "quota-exceeded" && ctx.error.code !== "provider-not-authenticated"
          }
        ]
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
  const mode = req.mode ?? "read-only";
  const args = ["exec", "--json", "--skip-git-repo-check", "--color", "never", "-C", req.cwd];
  if (mode === "read-only") {
    args.push("--sandbox", "read-only");
  } else if (req.dangerousSkipPermissions) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    args.push("--sandbox", "workspace-write");
  }
  if (!req.persistSession && !req.resumeSessionId) {
    args.push("--ephemeral");
  }
  if (req.model) args.push("--model", req.model);
  if (req.effort) args.push("-c", `model_reasoning_effort="${req.effort}"`);
  if (files.schemaFile) args.push("--output-schema", files.schemaFile);
  args.push("--output-last-message", files.lastMessageFile);
  if (req.resumeSessionId) {
    args.push("resume", req.resumeSessionId, "-");
  } else {
    args.push("-");
  }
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
    const [probe, auth] = await Promise.all([
      probeVersion({ binary }),
      probeCodexAuth(binary)
    ]);
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION3);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      ...auth,
      versionTooOld,
      minimumVersion: MINIMUM_VERSION3,
      installHint: versionTooOld ? `Codex ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION3}. Run \`npm install -g @openai/codex\` to upgrade.` : auth.authStatus === "missing" ? "Run `codex login` to sign in with your ChatGPT subscription." : void 0,
      docsUrl: DOCS_URL3,
      installUrl: INSTALL_URL3
    };
  }
  startRun(req) {
    const runId = randomUUID4();
    const runAbort = new AbortController();
    const onParentAbort = () => runAbort.abort();
    if (req.signal.aborted) runAbort.abort();
    else req.signal.addEventListener("abort", onParentAbort, { once: true });
    const result = this.run({ ...req, signal: runAbort.signal }).finally(() => {
      req.signal.removeEventListener("abort", onParentAbort);
    });
    return {
      runId,
      result,
      cancel: async () => {
        runAbort.abort();
      }
    };
  }
  async run(req) {
    return runWithSchemaValidationAndRepair(
      (r) => this.executeOnce(r),
      req,
      Boolean(req.persistSession || req.resumeSessionId)
    );
  }
  async executeOnce(req) {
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
    if (detection.authStatus === "missing") {
      const error = {
        code: "provider-not-authenticated",
        message: detection.authDetail ?? "Codex CLI is not signed in. Run `codex login`."
      };
      req.onEvent({
        kind: "error",
        code: error.code,
        message: error.message,
        recoverable: false,
        hint: "Run `codex login` to sign in."
      });
      return { exitCode: -1, durationMs: Date.now() - started, error };
    }
    const tmp = fs2.mkdtempSync(path2.join(os2.tmpdir(), "cli-agents-codex-"));
    try {
      fs2.chmodSync(tmp, 448);
    } catch {
    }
    const lastMessageFile = path2.join(tmp, "last-message.txt");
    let schemaFile;
    if (req.jsonSchema) {
      schemaFile = path2.join(tmp, "schema.json");
      fs2.writeFileSync(schemaFile, JSON.stringify(prepareCodexJsonSchema(req.jsonSchema)), {
        encoding: "utf-8",
        mode: 384
      });
    }
    const args = buildCodexArgs(req, { schemaFile, lastMessageFile });
    req.onEvent({ kind: "session-start", provider: "codex", model: req.model, cwd: req.cwd });
    const ctx = createCodexParseContext();
    let rawStdout = "";
    let rawStderr = "";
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
          rawStderr += line + "\n";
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
      managed.child.stdin.write(
        req.systemPrompt ? `${req.systemPrompt}

---

${req.prompt}` : req.prompt
      );
      managed.child.stdin.end();
    } catch {
    }
    try {
      const { code, timedOut } = await managed.exit;
      const durationMs = Date.now() - started;
      let lastMessage = ctx.lastMessage;
      if (fs2.existsSync(lastMessageFile)) {
        const fromFile = fs2.readFileSync(lastMessageFile, "utf-8").trim();
        if (fromFile) lastMessage = fromFile;
      }
      let structuredOutput;
      if (lastMessage !== void 0 && (req.jsonSchema || req.outputMode === "json")) {
        try {
          structuredOutput = JSON.parse(lastMessage);
        } catch {
          structuredOutput = lastMessage;
        }
      }
      let error = ctx.error;
      if (!error && code !== 0 && rawStderr.trim()) {
        error = classifyCodexError(rawStderr.trim());
      }
      if (timedOut) {
        const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
        error = {
          code: "cancelled",
          message: `Codex session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
        };
        structuredOutput = void 0;
      }
      const modelMeta = resolveModelMetadata("codex", req.model, ctx.reportedModel);
      req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: ctx.tokensIn || void 0,
        tokensOut: ctx.tokensOut || void 0,
        ...lastMessage !== void 0 && !error ? { text: lastMessage } : {},
        ...structuredOutput !== void 0 ? { structuredOutput } : {},
        rawOutput: rawStdout,
        ...modelMeta,
        ...error ? { error } : {},
        ...ctx.threadId ? { sessionId: ctx.threadId } : {},
        ...timedOut ? { timedOut } : {}
      };
    } finally {
      fs2.rmSync(tmp, { recursive: true, force: true });
    }
  }
  async cancel() {
    await this.procs.cancelAll();
  }
};

// src/main/providers/fake.ts
import { randomUUID as randomUUID5 } from "crypto";
import fs3 from "fs";
import path3 from "path";
var CAPABILITIES4 = { mcp: false, streamJson: true, abortSignal: true };
var FakeProvider = class {
  id = "fake";
  capabilities = CAPABILITIES4;
  minimumVersion = "0.0.0";
  calls = [];
  steps;
  used = /* @__PURE__ */ new Set();
  constructor(script = []) {
    if (typeof script === "string") {
      this.steps = JSON.parse(fs3.readFileSync(script, "utf-8")).steps;
    } else {
      this.steps = Array.isArray(script) ? script : script.steps;
    }
  }
  async detect() {
    return {
      installed: true,
      version: "0.0.0",
      binaryPath: "fake",
      authStatus: "ok",
      authMethod: "subscription",
      authDetail: "Fake provider (in-memory test double)"
    };
  }
  startRun(req) {
    const runId = randomUUID5();
    const runAbort = new AbortController();
    const onParentAbort = () => runAbort.abort();
    if (req.signal.aborted) runAbort.abort();
    else req.signal.addEventListener("abort", onParentAbort, { once: true });
    const result = this.run({ ...req, signal: runAbort.signal }).finally(() => {
      req.signal.removeEventListener("abort", onParentAbort);
    });
    return {
      runId,
      result,
      cancel: async () => {
        runAbort.abort();
      }
    };
  }
  async run(req) {
    return runWithSchemaValidationAndRepair((r) => this.executeOnce(r), req, true);
  }
  async executeOnce(req) {
    const mode = req.mode ?? "read-only";
    this.calls.push({
      cwd: req.cwd,
      model: req.model,
      effort: req.effort,
      mode,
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
    if (step.delayMs && step.delayMs > 0) {
      await new Promise((resolve) => {
        if (req.signal.aborted) {
          resolve();
          return;
        }
        const t = setTimeout(resolve, step.delayMs);
        req.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true }
        );
      });
      if (req.signal.aborted) {
        const error = { code: "cancelled", message: "Fake provider run cancelled" };
        req.onEvent({ kind: "session-end", durationMs, ok: false });
        return { exitCode: 130, durationMs, error };
      }
    }
    if (step.toolCalls) {
      for (const tc of step.toolCalls) {
        req.onEvent({
          kind: "tool-call",
          id: tc.id ?? `fake-tc-${randomUUID5()}`,
          tool: tc.tool,
          input: tc.input
        });
      }
    }
    if (step.writeFiles) {
      for (const [rel] of Object.entries(step.writeFiles)) {
        if (!rel || path3.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
          throw new Error(
            `fake provider: writeFiles path '${rel}' must be relative and inside the working directory`
          );
        }
      }
      if (mode === "read-only") {
        const error = {
          code: "file-write-blocked",
          message: "FakeProvider blocked writeFiles because mode is read-only"
        };
        req.onEvent({ kind: "error", code: error.code, message: error.message, recoverable: false });
        req.onEvent({ kind: "session-end", durationMs, ok: false });
        return { exitCode: 1, durationMs, error };
      }
      for (const [rel, content] of Object.entries(step.writeFiles)) {
        const file = path3.join(req.cwd, rel);
        fs3.mkdirSync(path3.dirname(file), { recursive: true });
        fs3.writeFileSync(file, content, "utf-8");
      }
    }
    const resolvedText = step.text ?? (typeof step.output === "string" ? step.output : step.output !== void 0 ? JSON.stringify(step.output) : void 0);
    if (resolvedText && !step.error) {
      req.onEvent({
        kind: "message",
        role: "assistant",
        text: resolvedText,
        markdown: true,
        final: true
      });
    }
    if (step.error) {
      req.onEvent({
        kind: "error",
        code: step.error.code,
        message: step.error.message,
        recoverable: false
      });
    }
    const modelMeta = resolveModelMetadata("fake", req.model, step.reportedModel);
    req.onEvent({ kind: "session-end", durationMs, ok: !step.error });
    return {
      exitCode: step.exitCode ?? (step.error ? 1 : 0),
      durationMs,
      ...step.tokensIn !== void 0 ? { tokensIn: step.tokensIn } : {},
      ...step.tokensOut !== void 0 ? { tokensOut: step.tokensOut } : {},
      ...resolvedText !== void 0 && !step.error ? { text: resolvedText } : {},
      ...step.output !== void 0 ? {
        structuredOutput: step.output,
        rawOutput: typeof step.output === "string" ? step.output : JSON.stringify(step.output)
      } : {},
      ...modelMeta,
      ...step.error ? { error: step.error } : {},
      ...step.sessionId ? { sessionId: step.sessionId } : {}
    };
  }
  async cancel() {
  }
};

// src/main/providers/opencode.ts
import { randomUUID as randomUUID6 } from "crypto";
import fs4 from "fs";
import os3 from "os";
import path4 from "path";

// src/main/streamParsers/opencode-events.ts
var _counter3 = 0;
function generateId3() {
  _counter3 = (_counter3 + 1) % 1e6;
  return `opencode-${Date.now()}-${_counter3}`;
}
var OPENCODE_QUOTA_TEXT = /session limit|usage limit|weekly limit|rate limit|quota|too many requests|429/i;
var OPENCODE_AUTH_TEXT = /not logged in|not authenticated|unauthorized|401|no credentials|opencode auth login|invalid api key|api key has expired|token has expired|authentication failed/i;
function classifyOpenCodeError(message) {
  if (OPENCODE_QUOTA_TEXT.test(message)) {
    return { code: "quota-exceeded", message };
  }
  if (OPENCODE_AUTH_TEXT.test(message)) {
    return { code: "provider-not-authenticated", message };
  }
  return { code: "unknown", message };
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
              id: String(evt.id ?? generateId3()),
              tool: String(evt.tool ?? evt.name ?? "unknown"),
              input: evt.input ?? evt.arguments ?? {}
            }
          ];
        case "tool_result":
        case "tool-result":
          return [
            {
              kind: "tool-result",
              id: String(evt.id ?? generateId3()),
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
        case "error": {
          const msg = String(evt.message ?? evt.error ?? "OpenCode reported an error");
          const classified = classifyOpenCodeError(msg);
          return [
            {
              kind: "error",
              code: classified.code,
              message: msg,
              recoverable: false
            }
          ];
        }
      }
    } catch {
    }
  }
  return [{ kind: "message", role: "assistant", text, markdown: false }];
}
function createOpenCodeJsonContext() {
  return { texts: [], tokensIn: 0, tokensOut: 0, costUsd: 0 };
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
  const modelId = typeof evt.modelID === "string" ? evt.modelID : typeof part.modelID === "string" ? part.modelID : void 0;
  const providerId = typeof evt.providerID === "string" ? evt.providerID : typeof part.providerID === "string" ? part.providerID : void 0;
  if (modelId) {
    ctx.reportedModel = providerId ? `${providerId}/${modelId}` : modelId;
  }
  switch (evt.type) {
    case "text": {
      const t = typeof part.text === "string" ? part.text : "";
      if (!t) return [];
      ctx.texts.push(t);
      return [{ kind: "message", role: "assistant", text: t, markdown: true }];
    }
    case "tool_use": {
      const tool = typeof part.tool === "string" ? part.tool : "unknown";
      const id = typeof part.id === "string" ? part.id : typeof part.callID === "string" ? part.callID : generateId3();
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
          recoverable: ctx.error.code !== "quota-exceeded" && ctx.error.code !== "provider-not-authenticated"
        }
      ];
    }
    default:
      return [];
  }
}

// src/main/providers/opencode.ts
var MINIMUM_VERSION4 = "0.1.0";
var BINARY4 = "opencode";
var DOCS_URL4 = "https://opencode.ai";
var INSTALL_URL4 = "https://opencode.ai/docs/getting-started";
var INSTALL_HINT4 = `Install OpenCode from ${DOCS_URL4} and run \`opencode auth login\` to verify.`;
var CAPABILITIES5 = {
  mcp: true,
  streamJson: true,
  abortSignal: true
};
function buildOpenCodeIsolatedConfig(mode) {
  if (mode === "read-only") {
    return {
      $schema: "https://opencode.ai/config.json",
      mcp: { servers: {} },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "read", resource: "*.env.*", effect: "deny" },
        { action: "read", resource: "*.env.example", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "write", resource: "*", effect: "deny" },
        { action: "patch", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "bash", resource: "*", effect: "deny" },
        { action: "webfetch", resource: "*", effect: "deny" },
        { action: "websearch", resource: "*", effect: "deny" },
        { action: "browser", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" }
      ]
    };
  }
  return {
    $schema: "https://opencode.ai/config.json",
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "deny" },
      { action: "read", resource: "*.env.*", effect: "deny" },
      { action: "read", resource: "*.env.example", effect: "allow" },
      { action: "question", resource: "*", effect: "deny" },
      { action: "browser", resource: "*", effect: "deny" }
    ]
  };
}
function buildOpenCodeArgs(req) {
  const args = ["run", "--standalone", "--archived", "--format", "json"];
  if (req.model) args.push("--model", req.model);
  if (req.resumeSessionId) args.push("--session", req.resumeSessionId);
  return args;
}
var OpenCodeProvider = class {
  id = "opencode";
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
    const [probe, auth] = await Promise.all([
      probeVersion({ binary }),
      probeOpenCodeAuth(binary)
    ]);
    const versionTooOld = !isVersionAtLeast(probe.version, MINIMUM_VERSION4);
    return {
      installed: true,
      version: probe.version,
      binaryPath: binary,
      ...auth,
      versionTooOld,
      minimumVersion: MINIMUM_VERSION4,
      installHint: versionTooOld ? `OpenCode ${probe.version ?? "unknown"} is older than ${MINIMUM_VERSION4}. Update and retry.` : auth.authStatus === "missing" ? "Run `opencode auth login` to connect an OpenCode Go or subscription provider." : void 0,
      docsUrl: DOCS_URL4,
      installUrl: INSTALL_URL4
    };
  }
  startRun(req) {
    const runId = randomUUID6();
    const runAbort = new AbortController();
    const onParentAbort = () => runAbort.abort();
    if (req.signal.aborted) runAbort.abort();
    else req.signal.addEventListener("abort", onParentAbort, { once: true });
    const result = this.run({ ...req, signal: runAbort.signal }).finally(() => {
      req.signal.removeEventListener("abort", onParentAbort);
    });
    return {
      runId,
      result,
      cancel: async () => {
        runAbort.abort();
      }
    };
  }
  async run(req) {
    return runWithSchemaValidationAndRepair((r) => this.executeOnce(r), req, true);
  }
  async executeOnce(req) {
    const started = Date.now();
    const detection = await this.detect();
    if (!detection.installed || !detection.binaryPath) {
      req.onEvent({
        kind: "error",
        code: "provider-not-installed",
        message: "OpenCode is not installed or not on PATH.",
        recoverable: false,
        hint: INSTALL_HINT4
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.versionTooOld) {
      req.onEvent({
        kind: "error",
        code: "provider-version-too-old",
        message: `OpenCode ${detection.version} is older than ${MINIMUM_VERSION4}.`,
        recoverable: false,
        hint: detection.installHint
      });
      return { exitCode: -1, durationMs: Date.now() - started };
    }
    if (detection.authStatus === "missing") {
      const error = {
        code: "provider-not-authenticated",
        message: detection.authDetail ?? "OpenCode has no stored credentials. Run `opencode auth login`."
      };
      req.onEvent({
        kind: "error",
        code: error.code,
        message: error.message,
        recoverable: false,
        hint: "Run `opencode auth login`."
      });
      return { exitCode: -1, durationMs: Date.now() - started, error };
    }
    const mode = req.mode ?? "read-only";
    const isJsonMode = req.outputMode === "json" || !!req.jsonSchema;
    const args = buildOpenCodeArgs(req);
    const tmpDir = fs4.mkdtempSync(path4.join(os3.tmpdir(), "cli-agents-opencode-"));
    try {
      fs4.chmodSync(tmpDir, 448);
    } catch {
    }
    const xdgConfigHome = path4.join(tmpDir, "xdg-config");
    const openCodeConfigDir = path4.join(xdgConfigHome, "opencode");
    fs4.mkdirSync(openCodeConfigDir, { recursive: true, mode: 448 });
    fs4.writeFileSync(
      path4.join(openCodeConfigDir, "opencode.json"),
      JSON.stringify(buildOpenCodeIsolatedConfig(mode), null, 2),
      { encoding: "utf-8", mode: 384 }
    );
    req.onEvent({ kind: "session-start", provider: "opencode", model: req.model, cwd: req.cwd });
    const ctx = createOpenCodeJsonContext();
    let rawStdout = "";
    let rawStderr = "";
    const managed = this.procs.spawn(
      {
        binary: detection.binaryPath,
        args,
        cwd: req.cwd,
        env: { XDG_CONFIG_HOME: xdgConfigHome },
        signal: req.signal,
        timeoutMs: req.timeoutMs
      },
      {
        onStdoutLine: (line) => {
          rawStdout += `${line}
`;
          const events = parseOpenCodeJsonLine(line, ctx);
          for (const ev of events) req.onEvent(ev);
        },
        onStderrLine: (line) => {
          if (!line.trim()) return;
          rawStderr += `${line}
`;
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
    try {
      const { code, timedOut } = await managed.exit;
      const durationMs = Date.now() - started;
      const answerText = ctx.texts.join("");
      let structuredOutput;
      if (isJsonMode && answerText.trim()) {
        const extracted = extractJsonCandidate(answerText);
        structuredOutput = extracted !== void 0 ? extracted : answerText;
      }
      let error = ctx.error;
      if (!error && code !== 0 && rawStderr.trim()) {
        error = classifyOpenCodeError(rawStderr.trim());
      }
      if (timedOut) {
        const limitSec = Math.round((req.timeoutMs ?? 10 * 60 * 1e3) / 1e3);
        error = {
          code: "cancelled",
          message: `OpenCode session timed out after ${limitSec}s${error ? ` (${error.message})` : ""}`
        };
        structuredOutput = void 0;
      }
      const modelMeta = resolveModelMetadata("opencode", req.model, ctx.reportedModel);
      req.onEvent({ kind: "session-end", durationMs, ok: code === 0 && !timedOut && !error });
      return {
        exitCode: code ?? -1,
        durationMs,
        tokensIn: ctx.tokensIn || void 0,
        tokensOut: ctx.tokensOut || void 0,
        costUsd: ctx.costUsd || void 0,
        ...answerText && !error ? { text: answerText } : {},
        ...structuredOutput !== void 0 ? { structuredOutput } : {},
        ...rawStdout ? { rawOutput: rawStdout } : {},
        ...modelMeta,
        ...error ? { error } : {},
        ...ctx.sessionId ? { sessionId: ctx.sessionId } : {},
        ...timedOut ? { timedOut } : {}
      };
    } finally {
      fs4.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  async cancel() {
    await this.procs.cancelAll();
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
   * by callers (a settings screen, `smartflows doctor`).
   */
  async getProviderStatuses(opts) {
    const all = await this.detectAll(opts);
    return Object.entries(all).map(
      ([id, det]) => detectionToStatus(id, det, opts?.requireSubscriptionAuth)
    );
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
function detectionToStatus(id, det, requireSubscriptionAuth = false) {
  let reason;
  let available = false;
  if (!det.installed) {
    reason = "not-installed";
  } else if (det.versionTooOld) {
    reason = "version-mismatch";
  } else if (det.authStatus === "missing") {
    reason = "not-authenticated";
  } else if (requireSubscriptionAuth && det.authMethod === "api-key") {
    reason = "api-key-disallowed";
  } else {
    reason = "ready";
    available = true;
  }
  return {
    id,
    available,
    reason,
    version: det.version,
    detail: det.authDetail,
    authMethod: det.authMethod,
    subscriptionTier: det.subscriptionTier,
    loginExpiresAt: det.loginExpiresAt,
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
  DEFAULT_PROVIDER_CONCURRENCY,
  DEFAULT_TERMINATION_LADDER,
  FakeProvider,
  OpenCodeProvider,
  ProcessManager,
  ProviderLockManager,
  RunQueue,
  buildAntigravityArgs,
  buildClaudeArgs,
  buildCodexArgs,
  buildOpenCodeArgs,
  buildOpenCodeIsolatedConfig,
  buildSanitizedChildEnv,
  buildSchemaRepairPrompt,
  classifyAntigravityError,
  classifyClaudeResultError,
  classifyClaudeStreamError,
  classifyCodexError,
  classifyOpenCodeError,
  compareSemver,
  createAntigravityParseContext,
  createCodexParseContext,
  createOpenCodeJsonContext,
  createStreamParseContext,
  evaluateStructuredResult,
  extractJsonCandidate,
  getProcessStartTime,
  inferModelFamily,
  isAllowedEnvKey,
  isProcessOwnerAlive,
  isVersionAtLeast,
  parseAntigravityAuthOutput,
  parseAntigravityStreamJsonLine,
  parseClaudeAuthOutput,
  parseClaudeJsonOutput,
  parseClaudeStreamJsonLine,
  parseCodexAuthOutput,
  parseCodexLine,
  parseOpenCodeAuthOutput,
  parseOpenCodeJsonLine,
  parseOpenCodeLine,
  prepareClaudeJsonSchema,
  prepareCodexJsonSchema,
  probeAntigravityAuth,
  probeAntigravityUsage,
  probeClaudeAuth,
  probeCodexAuth,
  probeOpenCodeAuth,
  probeVersion,
  resolveModelMetadata,
  runWithSchemaValidationAndRepair,
  stripTerminalNoise,
  validateAgainstJsonSchema,
  verifyOpenCodeModelSubscription,
  whichBinary
};
