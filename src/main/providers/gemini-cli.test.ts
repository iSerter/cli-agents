import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GeminiCliProvider } from './gemini-cli'

// A stand-in `gemini` on PATH: answers `--output-format json` with a single
// `{response, stats, session_id}` object; echoes the -p prompt and stdin
// length inside the response JSON.
const FAKE_GEMINI = `#!/usr/bin/env node
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('0.20.0'); process.exit(0) }
const pFlag = argv.indexOf('-p')
const prompt = pFlag >= 0 ? argv[pFlag + 1] : ''
let stdin = ''
process.stdin.on('data', (d) => { stdin += d })
process.stdin.on('end', () => {
  const out = {
    response: JSON.stringify({ prompt, stdinLen: stdin.length, args: argv }),
    stats: { models: { 'gemini-2.5-flash': { tokens: { prompt: 5, candidates: 2, total: 7 } } } },
    session_id: 'gsess-1'
  }
  console.log(JSON.stringify(out))
})
`

// A stand-in for the CLI after Google ended support for it: the reason is on
// stderr, stdout is empty and the exit code is 1.
const DEAD_GEMINI = `#!/usr/bin/env node
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('0.20.0'); process.exit(0) }
console.error('Loaded cached credentials.')
console.error('Error authenticating: IneligibleTierError: This client is no longer supported for Gemini Code Assist for individuals.')
process.exit(1)
`

describe('GeminiCliProvider.run against a stand-in CLI', () => {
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
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-gemini-'))
    fs.writeFileSync(path.join(binDir, 'gemini'), FAKE_GEMINI, { mode: 0o755 })
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}')
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(binDir, { recursive: true, force: true })
  })

  it('requests --output-format json via -p and returns the response as structured output', { timeout: 15000 }, async () => {
    const events: any[] = []
    const res = await new GeminiCliProvider().run(request({ model: 'gemini-2.5-flash', onEvent: (e: any) => events.push(e) }))
    expect(res.error).toBeUndefined()
    expect(res.sessionId).toBe('gsess-1')
    expect(res.tokensIn).toBe(5)
    expect(res.tokensOut).toBe(2)
    const out = res.structuredOutput as any
    // The prompt went through -p, not stdin (which was closed unread).
    expect(out.prompt).toBe('write the summary')
    expect(out.stdinLen).toBe(0)
    expect(out.args).toContain('--output-format')
    expect(out.args[out.args.indexOf('--output-format') + 1]).toBe('json')
    expect(out.args[out.args.indexOf('-p') + 1]).toBe('write the summary')
    // The answer stays visible in the transcript for operators.
    expect(events.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text.includes('"prompt"'))).toBe(true)
  })

  it('reports a CLI that cannot sign in as provider-not-authenticated', { timeout: 15000 }, async () => {
    fs.writeFileSync(path.join(binDir, 'gemini'), DEAD_GEMINI, { mode: 0o755 })
    const res = await new GeminiCliProvider().run(request())
    expect(res.exitCode).toBe(1)
    expect(res.error?.code).toBe('provider-not-authenticated')
    expect(res.error?.message).toMatch(/IneligibleTierError/)
  })

  it('sticks to stdin piping with no JSON flag outside JSON mode', { timeout: 15000 }, async () => {
    const res = await new GeminiCliProvider().run(request({ outputMode: undefined, jsonSchema: undefined }))
    expect(res.error).toBeUndefined()
    expect(res.structuredOutput).toBeUndefined()
  })
})
