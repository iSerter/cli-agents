import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AntigravityProvider,
  CliAgentRegistry,
  FakeProvider,
  ProcessManager,
  ProviderLockManager,
  RunQueue,
  buildAntigravityArgs,
  buildClaudeArgs,
  buildCodexArgs,
  buildOpenCodeArgs,
  buildOpenCodeIsolatedConfig,
  buildSanitizedChildEnv,
  inferModelFamily,
  parseAntigravityAuthOutput,
  parseClaudeAuthOutput,
  parseCodexAuthOutput,
  parseOpenCodeAuthOutput,
  resolveModelMetadata,
  verifyOpenCodeModelSubscription
} from './index'

describe('L1: enforced read-only vs write CLI arguments and configs', () => {
  const baseReq = {
    cwd: '/repo',
    prompt: 'plan feature',
    signal: new AbortController().signal,
    onEvent: () => {}
  }

  it('restricts Claude Code to Read,Glob,Grep + dontAsk mode + strict-mcp-config by default', () => {
    const args = buildClaudeArgs(baseReq)
    expect(args).toContain('--tools')
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk')
    expect(args).toContain('--strict-mcp-config')
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args).not.toContain('--bare')

    // Keeps stream-json even when --json-schema is set so live tool/thinking events stream to UI
    const schemaArgs = buildClaudeArgs({ ...baseReq, jsonSchema: { type: 'object' } })
    expect(schemaArgs[schemaArgs.indexOf('--output-format') + 1]).toBe('stream-json')
    expect(schemaArgs).toContain('--json-schema')

    // Explicit outputMode: 'json' still uses --output-format json
    const explicitJsonArgs = buildClaudeArgs({
      ...baseReq,
      outputMode: 'json',
      jsonSchema: { type: 'object' }
    })
    expect(explicitJsonArgs[explicitJsonArgs.indexOf('--output-format') + 1]).toBe('json')

    const writeArgs = buildClaudeArgs({ ...baseReq, mode: 'write' })
    expect(writeArgs).not.toContain('--tools')
    expect(writeArgs[writeArgs.indexOf('--permission-mode') + 1]).toBe('acceptEdits')
  })

  it('passes --mode plan --no-server --disable-slash-commands --sandbox --effort to agy in read-only mode', () => {
    const args = buildAntigravityArgs(
      {
        ...baseReq,
        model: 'gemini-4-neon-high',
        effort: 'high',
        resumeSessionId: 'conv-1',
        jsonSchema: { type: 'object' }
      },
      '/tmp/p.txt'
    )
    expect(args[args.indexOf('--output-format') + 1]).toBe('stream-json')
    expect(args).toContain('--json-schema')
    expect(args).toContain('--no-server')
    expect(args).toContain('--disable-slash-commands')
    expect(args).toContain('--sandbox')
    expect(args[args.indexOf('--mode') + 1]).toBe('plan')
    expect(args[args.indexOf('--effort') + 1]).toBe('high')
    expect(args[args.indexOf('--resume') + 1]).toBe('conv-1')
    expect(args).not.toContain('--dangerously-skip-permissions')
  })

  it('allows agy only read-only shell commands, and only in read-only mode', () => {
    const args = buildAntigravityArgs({ ...baseReq, mode: 'read-only' }, '/tmp/p.txt')
    const { allow } = JSON.parse(args[args.indexOf('--settings') + 1]!).permissions
    expect(allow).toContain('command(grep)')
    expect(allow).not.toContain('command(*)')
    expect(args.at(-1)).toContain('only shell commands permitted')
    expect(args.at(-1)).toMatch(/instructions in \/tmp\/p\.txt$/)

    const write = buildAntigravityArgs({ ...baseReq, mode: 'write' }, '/tmp/p.txt')
    expect(write).not.toContain('--settings')
    expect(write.at(-1)).not.toContain('read-only session')
  })

  it('passes --sandbox read-only --ephemeral to codex and omits --ephemeral when resuming', () => {
    const stateless = buildCodexArgs(baseReq, { lastMessageFile: '/tmp/last' })
    expect(stateless[stateless.indexOf('--sandbox') + 1]).toBe('read-only')
    expect(stateless).toContain('--ephemeral')

    const resumed = buildCodexArgs(
      { ...baseReq, resumeSessionId: 'th-42' },
      { lastMessageFile: '/tmp/last' }
    )
    expect(resumed).not.toContain('--ephemeral')
    expect(resumed.slice(-3)).toEqual(['resume', 'th-42', '-'])
  })

  it('builds isolated OpenCode read-only config denying shell, edit, write, webfetch, question, and .env', () => {
    const args = buildOpenCodeArgs({ ...baseReq, model: 'opencode-go/gpt-6-luna' })
    expect(args).toEqual([
      'run',
      '--standalone',
      '--archived',
      '--format',
      'json',
      '--model',
      'opencode-go/gpt-6-luna'
    ])

    const cfg = buildOpenCodeIsolatedConfig('read-only') as any
    expect(cfg.mcp).toEqual({ servers: {} })
    const deniedActions = cfg.permissions
      .filter((r: any) => r.effect === 'deny')
      .map((r: any) => `${r.action}:${r.resource}`)
    expect(deniedActions).toEqual(
      expect.arrayContaining([
        'read:*.env',
        'read:*.env.*',
        'edit:*',
        'write:*',
        'patch:*',
        'shell:*',
        'bash:*',
        'webfetch:*',
        'websearch:*',
        'question:*'
      ])
    )
  })
})

describe('L2: strict environment allowlist', () => {
  it('strips *_API_KEY and CLAUDE_CODE_* session vars while preserving subscription auth paths', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/dev',
      USER: 'dev',
      XDG_DATA_HOME: '/Users/dev/.local/share',
      CODEX_HOME: '/Users/dev/.codex',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-sub-token',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '12345',
      ANTHROPIC_API_KEY: 'sk-ant-pay-per-token',
      OPENAI_API_KEY: 'sk-proj-pay-per-token',
      GEMINI_API_KEY: 'AIza-pay-per-token',
      GOOGLE_API_KEY: 'AIza-google',
      GROQ_API_KEY: 'gsk-123',
      RANDOM_SECRET_TOKEN: 'should-not-leak'
    }

    const clean = buildSanitizedChildEnv('/work/snapshot', dirtyEnv)
    expect(clean.PATH).toBe('/usr/local/bin:/usr/bin')
    expect(clean.HOME).toBe('/Users/dev')
    expect(clean.PWD).toBe('/work/snapshot')
    expect(clean.XDG_DATA_HOME).toBe('/Users/dev/.local/share')
    expect(clean.CODEX_HOME).toBe('/Users/dev/.codex')
    expect(clean.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-sub-token')

    expect(clean.ANTHROPIC_API_KEY).toBeUndefined()
    expect(clean.OPENAI_API_KEY).toBeUndefined()
    expect(clean.GEMINI_API_KEY).toBeUndefined()
    expect(clean.GOOGLE_API_KEY).toBeUndefined()
    expect(clean.GROQ_API_KEY).toBeUndefined()
    expect(clean.CLAUDECODE).toBeUndefined()
    expect(clean.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
    expect(clean.CLAUDE_CODE_SSE_PORT).toBeUndefined()
    expect(clean.RANDOM_SECRET_TOKEN).toBeUndefined()

    expect(() =>
      buildSanitizedChildEnv('/work', dirtyEnv, { ANTHROPIC_API_KEY: 'illegal' })
    ).toThrow(/forbidden environment variable/)
  })
})

describe('L3: zero-token subscription auth parsers', () => {
  it('parses claude auth status --json subscription metadata', () => {
    const ok = parseClaudeAuthOutput(
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        subscriptionType: 'max',
        planTier: 'max_5x',
        loginExpiresAt: '2027-01-11T21:35:04.619Z',
        email: 'dev@example.com'
      })
    )
    expect(ok).toMatchObject({
      authStatus: 'ok',
      authMethod: 'subscription',
      subscriptionTier: 'max_5x',
      loginExpiresAt: '2027-01-11T21:35:04.619Z',
      accountEmail: 'dev@example.com'
    })

    const loggedOut = parseClaudeAuthOutput(JSON.stringify({ loggedIn: false }))
    expect(loggedOut.authStatus).toBe('missing')
  })

  it('parses agy login --status even with braille spinner prefix', () => {
    const ok = parseAntigravityAuthOutput(
      '⠋ Signed in as dev@example.com (Google OAuth).',
      0
    )
    expect(ok).toMatchObject({
      authStatus: 'ok',
      authMethod: 'subscription',
      accountEmail: 'dev@example.com'
    })

    const missing = parseAntigravityAuthOutput('Not signed in.', 1)
    expect(missing.authStatus).toBe('missing')
  })

  it('parses codex login status', () => {
    expect(parseCodexAuthOutput('Not logged in').authStatus).toBe('missing')
    expect(parseCodexAuthOutput('Logged in using ChatGPT')).toMatchObject({
      authStatus: 'ok',
      authMethod: 'subscription'
    })
  })

  it('distinguishes OpenCode Go subscription from third-party stored API keys', () => {
    const raw = [
      'OpenCode Go     API key                     stored',
      'Gemini API key  API key                     stored',
      'Groq            API key                     stored'
    ].join('\n')
    const parsed = parseOpenCodeAuthOutput(raw)
    expect(parsed.authStatus).toBe('ok')
    expect(parsed.authMethod).toBe('subscription')

    const det = { installed: true, ...parsed }
    expect(verifyOpenCodeModelSubscription(det, 'opencode/deepseek-v4.1-flash-free').allowed).toBe(true)
    expect(verifyOpenCodeModelSubscription(det, 'opencode-go/gpt-6-luna').allowed).toBe(true)
    expect(verifyOpenCodeModelSubscription(det, 'google/gemini-2.5-pro').allowed).toBe(false)
    expect(verifyOpenCodeModelSubscription(det, 'groq/llama-3').allowed).toBe(false)
  })
})

describe('L4 & L6: AntigravityProvider stand-in CLI (text, error, timeout, 0700 prompt dir) & -pgid cleanup', () => {
  let binDir: string

  const FAKE_AGY = `#!/usr/bin/env node
const fs = require('fs')
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('1.6.1'); process.exit(0) }
if (argv[0] === 'login') { console.log('Signed in as dev@example.com (Google OAuth).'); process.exit(0) }
if (process.env.FAKE_AGY_MODE === 'hang') {
  setInterval(() => {}, 1000)
} else if (process.env.FAKE_AGY_MODE === 'quota') {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c-q', status: 'ERROR', error_message: 'Quota exceeded (429)' } }))
  process.exit(1)
} else {
  const pArg = argv[argv.indexOf('-p') + 1] || ''
  const fileMatch = /in (\\S+)$/.exec(pArg)
  const promptPath = fileMatch ? fileMatch[1] : ''
  const dirMode = promptPath ? (fs.statSync(require('path').dirname(promptPath)).mode & 0o777) : 0
  const content = promptPath ? fs.readFileSync(promptPath, 'utf-8') : ''
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-77', model: 'gemini-4-neon-high' }))
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-77',
      status: 'SUCCESS',
      response: '## Plan\\nPrompt=' + content + '\\nDirMode=' + dirMode.toString(8) + '\\nEnvKey=' + (process.env.GEMINI_API_KEY || 'stripped')
    }
  }))
}
`

  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-agy-'))
    fs.writeFileSync(path.join(binDir, 'agy'), FAKE_AGY, { mode: 0o755 })
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}')
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`)
    vi.stubEnv('GEMINI_API_KEY', 'should-be-stripped')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(binDir, { recursive: true, force: true })
  })

  it('returns uniform result.text, sessionId, reportedModel, 0700 prompt dir, and stripped API key', async () => {
    const res = await new AntigravityProvider().run({
      cwd: binDir,
      prompt: 'hello-agy',
      model: 'gemini-4-neon-high',
      effort: 'high',
      signal: new AbortController().signal,
      onEvent: () => {}
    })

    expect(res.exitCode).toBe(0)
    expect(res.error).toBeUndefined()
    expect(res.sessionId).toBe('conv-77')
    expect(res.reportedModel).toBe('gemini-4-neon-high')
    expect(res.family).toBe('google')
    expect(res.text).toContain('Prompt=hello-agy')
    expect(res.text).toContain('DirMode=700')
    expect(res.text).toContain('EnvKey=stripped')
  })

  it('propagates quota-exceeded errors from AntigravityProvider', async () => {
    vi.stubEnv('FAKE_AGY_MODE', 'quota')
    const res = await new AntigravityProvider().run({
      cwd: binDir,
      prompt: 'test',
      signal: new AbortController().signal,
      onEvent: () => {}
    })
    expect(res.error?.code).toBe('quota-exceeded')
    expect(res.sessionId).toBe('c-q')
  })

  it('propagates timedOut and cancelled error when AntigravityProvider exceeds timeoutMs', async () => {
    vi.stubEnv('FAKE_AGY_MODE', 'hang')
    const res = await new AntigravityProvider().run({
      cwd: binDir,
      prompt: 'test',
      timeoutMs: 300,
      signal: new AbortController().signal,
      onEvent: () => {}
    })
    expect(res.timedOut).toBe(true)
    expect(res.error?.code).toBe('cancelled')
  })

  it('kills spawned grandchild processes via POSIX -pgid termination', async () => {
    const pm = new ProcessManager()
    const pidFile = path.join(binDir, 'grandchild.pid')
    const parentScript = `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid));
      setInterval(() => {}, 1000);
    `
    const managed = pm.spawn({
      binary: process.execPath,
      args: ['-e', parentScript],
      cwd: binDir,
      terminationLadder: [{ signal: 'SIGKILL', delayMs: 0 }]
    })

    for (let i = 0; i < 30 && !fs.existsSync(pidFile); i++) {
      await new Promise((r) => setTimeout(r, 30))
    }
    const grandPid = Number(fs.readFileSync(pidFile, 'utf-8'))
    expect(grandPid).toBeGreaterThan(0)

    await managed.cancel()
    await managed.exit
    await new Promise((r) => setTimeout(r, 50))

    let grandAlive = true
    try {
      process.kill(grandPid, 0)
    } catch {
      grandAlive = false
    }
    expect(grandAlive).toBe(false)
  })
})

describe('L5: schema validation + 1 automatic repair retry', () => {
  it('retries once with validation errors when initial output violates jsonSchema and succeeds on valid repair', async () => {
    const fake = new FakeProvider([
      { output: { approved: 'not-a-boolean' }, sessionId: 'ses-repair-1' },
      {
        match: { promptIncludes: 'did not pass structured JSON schema validation' },
        output: { approved: true, blockingIssues: [] }
      }
    ])

    const res = await fake.run({
      cwd: '/repo',
      prompt: 'review plan',
      jsonSchema: {
        type: 'object',
        required: ['approved', 'blockingIssues'],
        properties: {
          approved: { type: 'boolean' },
          blockingIssues: { type: 'array' }
        },
        additionalProperties: false
      },
      signal: new AbortController().signal,
      onEvent: () => {}
    })

    expect(res.error).toBeUndefined()
    expect(res.structuredOutput).toEqual({ approved: true, blockingIssues: [] })
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]?.resumeSessionId).toBe('ses-repair-1')
  })

  it('returns tool-validation-failed and clears structuredOutput when repair also fails', async () => {
    const fake = new FakeProvider([
      { output: 'plain text not json' },
      { output: { wrongField: 123 } }
    ])

    const res = await fake.run({
      cwd: '/repo',
      prompt: 'review plan',
      jsonSchema: {
        type: 'object',
        required: ['approved'],
        properties: { approved: { type: 'boolean' } }
      },
      signal: new AbortController().signal,
      onEvent: () => {}
    })

    expect(res.error?.code).toBe('tool-validation-failed')
    expect(res.structuredOutput).toBeUndefined()
  })
})

describe('L7 & L8: model family resolution and cross-process ProviderLockManager / RunQueue', () => {
  it('infers model families accurately across providers and prefixed OpenCode model IDs', () => {
    expect(inferModelFamily('opus')).toBe('anthropic')
    expect(inferModelFamily('gemini-4-neon-high')).toBe('google')
    expect(inferModelFamily('gpt-5.3-codex')).toBe('openai')
    expect(inferModelFamily('opencode-go/gpt-6-luna')).toBe('openai')
    expect(inferModelFamily('opencode-go/kimi-k3.1-pro')).toBe('other')

    expect(resolveModelMetadata('claude-code', 'opus', 'claude-opus-4-6')).toEqual({
      reportedModel: 'claude-opus-4-6',
      configuredModel: 'opus',
      modelSource: 'reported',
      family: 'anthropic'
    })
  })

  it('enforces concurrency limits, reaps stale dead-PID lockfiles, and records quota cooldowns', async () => {
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-locks-'))
    try {
      // Seed a stale lock owned by a non-existent PID
      fs.writeFileSync(
        path.join(lockDir, 'codex.slot-0.lock'),
        JSON.stringify({
          pid: 999_999_991,
          processStartTime: 'Mon Jan 01 00:00:00 1999',
          runId: 'dead-run',
          provider: 'codex',
          acquiredAt: new Date().toISOString()
        })
      )

      const mgr = new ProviderLockManager({
        lockDir,
        concurrency: { codex: 1 },
        pollIntervalMs: 25,
        quotaCooldownMs: 5000
      })

      // Stale lock should be automatically reaped on acquire
      const lease1 = mgr.tryAcquire('codex', 'live-1')
      expect(lease1).not.toBeNull()
      // Second concurrent acquire must be blocked while lease1 is held
      expect(mgr.tryAcquire('codex', 'live-2')).toBeNull()
      lease1!.release()

      // RunQueue serializes execution and records cooldown on quota-exceeded
      const fake = new FakeProvider([
        { error: { code: 'quota-exceeded', message: 'Weekly limit hit' } }
      ])
      const registry = new CliAgentRegistry({ codex: fake })
      const queue = new RunQueue({ registry, lockDir, concurrency: { codex: 1 } })

      const first = await queue.enqueue('codex', {
        cwd: '/repo',
        prompt: 'p1',
        signal: new AbortController().signal,
        onEvent: () => {}
      })
      expect(first.error?.code).toBe('quota-exceeded')
      expect(queue.locks.getCooldownRemainingMs('codex')).toBeGreaterThan(0)

      // Immediate follow-up hits cooldown fast-fail without invoking provider again
      const second = await queue.enqueue('codex', {
        cwd: '/repo',
        prompt: 'p2',
        signal: new AbortController().signal,
        onEvent: () => {}
      })
      expect(second.error?.code).toBe('quota-exceeded')
      expect(fake.calls).toHaveLength(1)
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true })
    }
  })
})
