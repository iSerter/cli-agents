# cli-agents

Run AI coding agent CLIs headless from Node.js through one interface:

| Provider id   | CLI        | Headless mode it drives                               |
|---------------|------------|-------------------------------------------------------|
| `claude-code` | `claude`   | `claude --print --output-format stream-json \| json`  |
| `codex`       | `codex`    | `codex exec --json` (prompt on stdin)                 |
| `antigravity` | `agy`      | `agy -p … --output-format stream-json \| json`        |
| `gemini-cli`  | `gemini`   | `gemini --yolo [-p … --output-format json]`           |
| `opencode`    | `opencode` | `opencode run --format json \| default`               |
| `fake`        | none       | Scripted answers for tests; spawns nothing            |

Each CLI is called as its own vendor binary, signed in the way you normally sign
it in. That means the runs use **your existing subscriptions or logins**
(Claude Pro/Max, ChatGPT, Google, OpenCode, …). The package never handles model
API keys or OAuth tokens itself.

What you get:

- **One request/result shape** (`CliRunRequest` → `CliRunResult`) for every CLI.
- **Normalized streaming events** (`message`, `thinking`, `tool-call`,
  `tool-result`, `cost`, `error`, `session-start/end`, …) parsed from each CLI's
  own output format.
- **Structured output**: pass a JSON Schema. It goes to the CLI's native schema
  flag where one exists (`claude --json-schema`, `codex --output-schema`,
  `agy --json-schema`). Otherwise the answer is pulled out of the text with a
  tolerant JSON extractor.
- **Errors you can act on**: usage limits and 429s come back as
  `quota-exceeded`, and sign-in failures as `provider-not-authenticated`.
- **Process control**: prompts go over stdin or a prompt file, not argv. There
  are wall-clock timeouts, and cancelling goes SIGINT → SIGTERM → SIGKILL so no
  zombie processes are left behind.
- **Detection**: is each CLI installed, which version, and is it new enough.
- **Session resume** where the CLI supports it (`resumeSessionId`).
- **`FakeProvider`** for zero-token tests. It replays scripted steps and can
  write files the way an agent would.

## Install

Not published to npm yet. Install it from GitHub. The built `dist/` is committed,
so no build step runs on install:

```bash
pnpm add github:iSerter/cli-agents
# or: npm install github:iSerter/cli-agents
```

Requires Node.js 22 or later. Install and sign in to the CLIs you want to use.

## Usage

```ts
import { CliAgentRegistry } from '@iserter/cli-agents'

const agents = new CliAgentRegistry()

// Which CLIs are usable on this machine?
for (const s of await agents.getProviderStatuses()) {
  console.log(s.id, s.reason, s.version)
}

const ac = new AbortController()
const result = await agents.get('claude-code').run({
  cwd: '/path/to/project',
  prompt: 'Summarize the architecture of this repo.',
  model: 'opus',
  signal: ac.signal,
  timeoutMs: 15 * 60_000,
  onEvent: (e) => {
    if (e.kind === 'tool-call') console.log('→', e.tool)
    if (e.kind === 'message' && e.final) console.log(e.text)
  }
})

console.log(result.exitCode, result.tokensIn, result.tokensOut, result.error)
```

Structured output:

```ts
const verdict = await agents.get('codex').run({
  cwd,
  prompt: 'Review the plan in tasks/x/master-plan.md against the rubric.',
  jsonSchema: {
    type: 'object',
    properties: {
      approved: { type: 'boolean' },
      blocking_issues: { type: 'array', items: { type: 'string' } }
    },
    required: ['approved', 'blocking_issues']
  },
  signal: ac.signal,
  onEvent: () => {}
})
console.log(verdict.structuredOutput) // { approved: false, blocking_issues: [...] }
```

Tests without spending tokens:

```ts
import { CliAgentRegistry, FakeProvider } from '@iserter/cli-agents'

const agents = new CliAgentRegistry({
  fake: new FakeProvider([
    { match: { promptIncludes: 'review' }, output: { approved: true, blocking_issues: [] } }
  ])
})
```

## Permissions: read this before running agents unattended

The CLIs run with the permissions of the calling process, in `cwd`. Current
defaults:

| Provider      | Default behaviour                                                                                     |
|---------------|-------------------------------------------------------------------------------------------------------|
| `claude-code` | Streaming mode passes `--dangerously-skip-permissions`. JSON mode does so only if `dangerousSkipPermissions` is set. `allowedTools` is honoured. |
| `codex`       | `--sandbox workspace-write`. `dangerousSkipPermissions` switches to `--dangerously-bypass-approvals-and-sandbox`. |
| `antigravity` | Always passes `--dangerously-skip-permissions`.                                                        |
| `gemini-cli`  | Always passes `--yolo` and sets `GEMINI_CLI_TRUST_WORKSPACE=true`.                                     |
| `opencode`    | Whatever your OpenCode permission config says.                                                        |

The child process inherits the parent's environment, with `PWD` set to `cwd`.
If you run agents on untrusted input, run them in a container or sandbox, and
pass only the environment they need. An explicit read-only/write mode and an
environment allowlist are on the roadmap.

## Status

`0.x`: extracted from a production app where it drives all five CLIs, and
published so other projects can reuse it. Expect breaking changes before 1.0.
CLIs change their flags and output formats often. Unknown event types are
ignored rather than dumped into transcripts, but keep your CLIs within the
versions you have tested.

Roadmap:

- explicit `mode: 'read-only' | 'write'` per run, mapped onto each CLI's own
  sandbox or plan mode;
- an environment allowlist for child processes;
- real auth checks in `detect()` (`agy login --status`, `codex login status`, …);
- report which model actually answered;
- optional Agent Client Protocol (ACP) transport for CLIs that speak it
  (`agy acp`, `opencode acp`).

## Development

```bash
pnpm install
pnpm typecheck
pnpm test     # no real CLI is called; tests use stand-in binaries on PATH
pnpm build    # commit the updated dist/ with your change; CI checks it is current
```

## License

MIT
