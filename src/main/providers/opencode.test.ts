import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenCodeProvider } from './opencode'

// A stand-in `opencode` on PATH: answers `--format json` NDJSON in JSON mode
// and TUI-ish prose otherwise; echoes the prompt (stdin) and argv as JSON.
const FAKE_OPENCODE = `#!/usr/bin/env node
const argv = process.argv.slice(2)
if (argv.includes('--version')) { console.log('opencode 2.0.14'); process.exit(0) }
if (argv[0] === 'auth') { console.log('OpenCode Go     API key     stored'); process.exit(0) }
let stdin = ''
process.stdin.on('data', (d) => { stdin += d })
process.stdin.on('end', () => {
  if (process.env.FAKE_OPENCODE_MODE === 'quota') {
    console.log(JSON.stringify({ type: 'error', timestamp: 1, sessionID: 'ses-q', error: { name: 'X', data: { message: 'You have hit your usage limit.' } } }))
    process.exit(1)
  }
  const jsonMode = argv[argv.indexOf('--format') + 1] === 'json'
  if (!jsonMode) {
    console.log('> build · test')
    console.log('just prose, no JSON here')
    return
  }
  const answer = JSON.stringify({ prompt: stdin, args: argv })
  console.log(JSON.stringify({ type: 'step_start', timestamp: 1, sessionID: 'ses-9', part: { type: 'step-start' } }))
  console.log(JSON.stringify({ type: 'text', timestamp: 2, sessionID: 'ses-9', part: { type: 'text', text: answer } }))
  console.log(JSON.stringify({ type: 'step_finish', timestamp: 3, sessionID: 'ses-9', part: { type: 'step-finish', reason: 'stop', tokens: { input: 7, output: 2 }, cost: 0.01 } }))
})
`

describe('OpenCodeProvider.run against a stand-in CLI', () => {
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
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-opencode-'))
    fs.writeFileSync(path.join(binDir, 'opencode'), FAKE_OPENCODE, { mode: 0o755 })
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}')
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(binDir, { recursive: true, force: true })
  })

  it('requests --format json and returns the answer as structured output', { timeout: 15000 }, async () => {
    const res = await new OpenCodeProvider().run(request({ model: 'm1' }))
    expect(res.error).toBeUndefined()
    expect(res.sessionId).toBe('ses-9')
    expect(res.tokensIn).toBe(7)
    expect(res.tokensOut).toBe(2)
    expect(res.costUsd).toBe(0.01)
    const out = res.structuredOutput as any
    expect(out.prompt).toBe('write the summary')
    expect(out.args[out.args.indexOf('--format') + 1]).toBe('json')
    expect(out.args[out.args.indexOf('--model') + 1]).toBe('m1')
    expect(res.rawOutput).toContain('"type":"text"')
  })

  it('populates result.text without structuredOutput when jsonSchema/json mode is omitted', { timeout: 15000 }, async () => {
    const res = await new OpenCodeProvider().run(request({ outputMode: undefined, jsonSchema: undefined }))
    expect(res.error).toBeUndefined()
    expect(res.structuredOutput).toBeUndefined()
    expect(res.text).toContain('write the summary')
    expect(res.text).toContain('--standalone')
    expect(res.text).toContain('--archived')
  })

  it('reports a usage limit as quota-exceeded', { timeout: 15000 }, async () => {
    vi.stubEnv('FAKE_OPENCODE_MODE', 'quota')
    const res = await new OpenCodeProvider().run(request())
    expect(res.error?.code).toBe('quota-exceeded')
  })
})
