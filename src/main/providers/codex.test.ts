import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyCodexError, createCodexParseContext, parseCodexLine } from '../streamParsers/codex-events'
import { CodexProvider, buildCodexArgs, prepareCodexJsonSchema } from './codex'

describe('buildCodexArgs', () => {
  const base = { cwd: '/w', prompt: 'p', signal: new AbortController().signal, onEvent: () => {} }

  it('maps model and effort onto --model and model_reasoning_effort', () => {
    const args = buildCodexArgs({ ...base, model: 'gpt-5-codex', effort: 'high' }, { lastMessageFile: '/t/last' })
    expect(args.slice(0, 2)).toEqual(['exec', '--json'])
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-5-codex')
    expect(args[args.indexOf('-c') + 1]).toBe('model_reasoning_effort="high"')
    expect(args[args.indexOf('--output-last-message') + 1]).toBe('/t/last')
    expect(args.at(-1)).toBe('-')
  })

  it('defaults to read-only ephemeral sandbox and switches to workspace-write or bypass in write mode', () => {
    const ro = buildCodexArgs(base, { lastMessageFile: 'l' })
    expect(ro).toContain('read-only')
    expect(ro).toContain('--ephemeral')
    const write = buildCodexArgs({ ...base, mode: 'write' }, { lastMessageFile: 'l' })
    expect(write).toContain('workspace-write')
    const open = buildCodexArgs({ ...base, mode: 'write', dangerousSkipPermissions: true }, { lastMessageFile: 'l' })
    expect(open).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(open).not.toContain('--sandbox')
  })

  it('passes a schema file only when one is given', () => {
    expect(buildCodexArgs(base, { lastMessageFile: 'l' })).not.toContain('--output-schema')
    const args = buildCodexArgs(base, { schemaFile: '/t/s.json', lastMessageFile: 'l' })
    expect(args[args.indexOf('--output-schema') + 1]).toBe('/t/s.json')
  })
})

describe('prepareCodexJsonSchema', () => {
  it('closes open object schemas, including nested ones', () => {
    const out = prepareCodexJsonSchema({
      type: 'object',
      properties: { a: { type: 'object', properties: {} }, b: { type: 'object', additionalProperties: true } }
    }) as any
    expect(out.additionalProperties).toBe(false)
    expect(out.properties.a.additionalProperties).toBe(false)
    expect(out.properties.b.additionalProperties).toBe(true)
  })
})

describe('parseCodexLine', () => {
  it('collects thread id, last message and usage', () => {
    const ctx = createCodexParseContext()
    parseCodexLine('{"type":"thread.started","thread_id":"th-1"}', ctx)
    parseCodexLine('{"type":"item.completed","item":{"type":"agent_message","text":"{\\"a\\":1}"}}', ctx)
    const usage = parseCodexLine('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":3}}', ctx)
    expect(ctx).toMatchObject({ threadId: 'th-1', lastMessage: '{"a":1}', tokensIn: 10, tokensOut: 3 })
    expect(usage.events).toEqual([{ kind: 'cost', tokensIn: 10, tokensOut: 3 }])
  })

  it('reads a usage-limit failure as a spent quota', () => {
    const ctx = createCodexParseContext()
    parseCodexLine(
      '{"type":"turn.failed","error":{"message":"You\\u2019ve hit your usage limit. Upgrade to Pro"}}',
      ctx
    )
    expect(ctx.error?.code).toBe('quota-exceeded')
    expect(classifyCodexError('model not found').code).toBe('unknown')
  })

  it('flags lines that are not JSON', () => {
    expect(parseCodexLine('Reading prompt from stdin...', createCodexParseContext()).unparseable).toBe(true)
  })
})

// A stand-in `codex` on PATH: echoes its argv and stdin as the last message.
const FAKE_CODEX = `#!/usr/bin/env node
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('codex-cli 9.9.9'); process.exit(0) }
if (argv[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0) }
let stdin = ''
process.stdin.on('data', (d) => { stdin += d })
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEX_MODE === 'quota') {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-q' }))
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } }))
    process.exit(1)
  }
  const out = JSON.stringify({ args: argv, prompt: stdin })
  require('fs').writeFileSync(argv[argv.indexOf('--output-last-message') + 1], out)
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }))
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: out } }))
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 2 } }))
})
`

describe('CodexProvider.run against a stand-in CLI', () => {
  let binDir: string
  const request = (extra: Record<string, unknown> = {}) => ({
    cwd: binDir,
    prompt: 'write the summary',
    signal: new AbortController().signal,
    onEvent: () => {},
    outputMode: 'json' as const,
    jsonSchema: { type: 'object' },
    ...extra
  })

  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-codex-'))
    // The stand-in is CommonJS (it calls require); the package.json keeps it so.
    fs.writeFileSync(path.join(binDir, 'codex'), FAKE_CODEX, { mode: 0o755 })
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}')
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(binDir, { recursive: true, force: true })
  })

  it('returns the last message as structured output, with usage and thread id', { timeout: 15000 }, async () => {
    const res = await new CodexProvider().run(request({ model: 'm1', effort: 'medium' }))
    expect(res.error).toBeUndefined()
    expect(res.sessionId).toBe('th-1')
    expect(res.tokensIn).toBe(7)
    expect(res.tokensOut).toBe(2)
    const args: string[] = (res.structuredOutput as any).args
    expect(args[args.indexOf('--model') + 1]).toBe('m1')
    expect(args).toContain('model_reasoning_effort="medium"')
    expect((res.structuredOutput as any).prompt).toBe('write the summary')
  })

  it('reports a usage limit as quota-exceeded', { timeout: 15000 }, async () => {
    vi.stubEnv('FAKE_CODEX_MODE', 'quota')
    const res = await new CodexProvider().run(request())
    expect(res.exitCode).toBe(1)
    expect(res.error?.code).toBe('quota-exceeded')
  })
})
