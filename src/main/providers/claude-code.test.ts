import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ClaudeCodeProvider,
  classifyClaudeResultError,
  parseClaudeJsonOutput,
  prepareClaudeJsonSchema
} from './claude-code'

describe('prepareClaudeJsonSchema', () => {
  it('rewrites draft 2020-12 $schema to draft-07 for Claude Code CLI', () => {
    const raw = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        title: { type: 'string' }
      }
    }

    const prepared = prepareClaudeJsonSchema(raw)
    expect(prepared.$schema).toBe('http://json-schema.org/draft-07/schema#')
    expect(prepared.type).toBe('object')
  })

  it('preserves existing draft-07 $schema intact', () => {
    const raw = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object'
    }

    const prepared = prepareClaudeJsonSchema(raw)
    expect(prepared.$schema).toBe('http://json-schema.org/draft-07/schema#')
  })

  it('handles schemas without $schema defined', () => {
    const raw = {
      type: 'object',
      properties: { count: { type: 'number' } }
    }

    const prepared = prepareClaudeJsonSchema(raw)
    expect(prepared.$schema).toBeUndefined()
    expect(prepared.type).toBe('object')
  })
})

describe('parseClaudeJsonOutput', () => {
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '{"ignored":true}',
    structured_output: { facts: [{ id: 'f1' }] },
    total_cost_usd: 0.42,
    usage: { input_tokens: 1200, output_tokens: 340 }
  }

  it('reads a single result object (no --verbose)', () => {
    expect(parseClaudeJsonOutput(JSON.stringify(result))).toEqual({
      structuredOutput: { facts: [{ id: 'f1' }] },
      costUsd: 0.42,
      tokensIn: 1200,
      tokensOut: 340
    })
  })

  it('reads the result event out of the verbose event array', () => {
    const events = [
      { type: 'system', subtype: 'init', session_id: 's1' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } },
      result
    ]
    const parsed = parseClaudeJsonOutput(`${JSON.stringify(events)}\n`)
    expect(parsed.structuredOutput).toEqual({ facts: [{ id: 'f1' }] })
    expect(parsed.costUsd).toBe(0.42)
    expect(parsed.tokensIn).toBe(1200)
  })

  it('takes the last result event when an array holds several', () => {
    const events = [
      { ...result, structured_output: { n: 1 } },
      { type: 'user' },
      { ...result, structured_output: { n: 2 } }
    ]
    expect(parseClaudeJsonOutput(JSON.stringify(events)).structuredOutput).toEqual({ n: 2 })
  })

  it('falls back to parsing `result` text when structured_output is absent', () => {
    const { structured_output: _drop, ...noStructured } = result
    expect(parseClaudeJsonOutput(JSON.stringify(noStructured)).structuredOutput).toEqual({ ignored: true })
  })

  it('keeps a non-JSON `result` as a string', () => {
    const raw = JSON.stringify({ type: 'result', result: 'plain words' })
    expect(parseClaudeJsonOutput(raw).structuredOutput).toBe('plain words')
  })

  it('returns nothing for an array without a result event', () => {
    expect(parseClaudeJsonOutput(JSON.stringify([{ type: 'system' }]))).toEqual({})
  })

  it('returns nothing for unparseable or non-object output', () => {
    expect(parseClaudeJsonOutput('not json')).toEqual({})
    expect(parseClaudeJsonOutput('42')).toEqual({})
    expect(parseClaudeJsonOutput('null')).toEqual({})
  })

  // The payload the CLI printed when a writer run hit the subscription limit.
  const sessionLimit = {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 429,
    terminal_reason: 'api_error',
    result: "You've hit your session limit · resets 10pm (UTC)",
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 }
  }

  it('reports a session-limit result as a quota error, not as the answer', () => {
    const events = [{ type: 'system', subtype: 'init' }, { type: 'assistant', error: 'rate_limit' }, sessionLimit]
    const parsed = parseClaudeJsonOutput(JSON.stringify(events))
    expect(parsed.structuredOutput).toBeUndefined()
    expect(parsed.error).toEqual({
      code: 'quota-exceeded',
      status: 429,
      message: "You've hit your session limit · resets 10pm (UTC)"
    })
    expect(parsed.costUsd).toBe(0)
  })

  it('reports other failed sessions as unknown errors', () => {
    const raw = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 500, result: 'Internal server error' })
    const parsed = parseClaudeJsonOutput(raw)
    expect(parsed.structuredOutput).toBeUndefined()
    expect(parsed.error).toEqual({ code: 'unknown', status: 500, message: 'Internal server error' })
  })

  it('keeps structured_output a failed session still produced', () => {
    const raw = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, structured_output: { n: 1 } })
    const parsed = parseClaudeJsonOutput(raw)
    expect(parsed.structuredOutput).toEqual({ n: 1 })
    expect(parsed.error?.code).toBe('unknown')
  })

  it('leaves a successful result without an error', () => {
    expect(parseClaudeJsonOutput(JSON.stringify(result)).error).toBeUndefined()
  })

  it('reads the session id off the result', () => {
    expect(parseClaudeJsonOutput(JSON.stringify({ ...result, session_id: 'sess-9' })).sessionId).toBe('sess-9')
    expect(parseClaudeJsonOutput(JSON.stringify(result)).sessionId).toBeUndefined()
  })

  it('reads the session id from earlier events when a killed run printed no result', () => {
    const events = [{ type: 'system', subtype: 'init', session_id: 'sess-init' }, { type: 'assistant' }]
    expect(parseClaudeJsonOutput(JSON.stringify(events))).toEqual({ sessionId: 'sess-init' })
  })
})

// A stand-in `claude` on PATH: prints its argv and stdin back as the structured
// output, or, in hang mode, waits until interrupted and then prints the aborted
// result the real CLI prints.
const FAKE_CLAUDE = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0) }
let stdin = ''
process.stdin.on('data', (d) => { stdin += d })
process.stdin.on('end', () => {
  if (process.env.FAKE_CLAUDE_MODE === 'hang') {
    process.on('SIGINT', () => {
      console.log(JSON.stringify([
        { type: 'system', subtype: 'init', session_id: 'sess-hang' },
        { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sess-hang' }
      ]))
      process.exit(0)
    })
    setInterval(() => {}, 1000)
    return
  }
  console.log(JSON.stringify([
    { type: 'system', subtype: 'init', session_id: 'sess-1' },
    { type: 'result', is_error: false, session_id: 'sess-1', structured_output: { args: process.argv.slice(2), prompt: stdin } }
  ]))
})
`

describe('ClaudeCodeProvider.run against a stand-in CLI', () => {
  let binDir: string
  const request = (extra: Record<string, unknown> = {}) => ({
    cwd: binDir,
    prompt: 'finish the brief',
    signal: new AbortController().signal,
    onEvent: () => {},
    outputMode: 'json' as const,
    jsonSchema: { type: 'object' },
    ...extra
  })

  beforeEach(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-claude-'))
    fs.writeFileSync(path.join(binDir, 'claude'), FAKE_CLAUDE, { mode: 0o755 })
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(binDir, { recursive: true, force: true })
  })

  it('resumes the given session and reports the session id it ran in', { timeout: 15000 }, async () => {
    const res = await new ClaudeCodeProvider().run(request({ resumeSessionId: 'sess-0' }))

    const args: string[] = res.structuredOutput.args
    expect(args[args.indexOf('--resume') + 1]).toBe('sess-0')
    expect(res.structuredOutput.prompt).toBe('finish the brief')
    expect(res.sessionId).toBe('sess-1')
    expect(res.error).toBeUndefined()
    expect(res.timedOut).toBeUndefined()
  })

  it('starts a new session when no resume id is given', { timeout: 15000 }, async () => {
    const res = await new ClaudeCodeProvider().run(request())
    expect(res.structuredOutput.args).not.toContain('--resume')
    expect(res.structuredOutput.args).not.toContain('--effort')
  })

  it('maps the generic model and effort onto --model and --effort', { timeout: 15000 }, async () => {
    const res = await new ClaudeCodeProvider().run(request({ model: 'haiku', effort: 'low' }))
    const args: string[] = res.structuredOutput.args
    expect(args[args.indexOf('--model') + 1]).toBe('haiku')
    expect(args[args.indexOf('--effort') + 1]).toBe('low')
  })

  it('says a session was stopped by the timeout, keeping its id for a resume', { timeout: 15000 }, async () => {
    vi.stubEnv('FAKE_CLAUDE_MODE', 'hang')
    const events: any[] = []

    const res = await new ClaudeCodeProvider().run(request({ timeoutMs: 1000, onEvent: (e: any) => events.push(e) }))

    expect(res.timedOut).toBe(true)
    expect(res.error).toEqual({
      code: 'cancelled',
      message: 'Claude Code session timed out after 1s (Claude Code session failed (error_during_execution))'
    })
    expect(res.sessionId).toBe('sess-hang')
    expect(res.structuredOutput).toBeUndefined()
    expect(events.at(-1)).toMatchObject({ kind: 'session-end', ok: false })
  })
})

describe('classifyClaudeResultError', () => {
  it('treats a 429 as a quota error whatever the text says', () => {
    expect(classifyClaudeResultError({ is_error: true, api_error_status: 429, result: 'Too many requests' }).code).toBe(
      'quota-exceeded'
    )
  })

  it.each([
    "You've hit your session limit · resets 3am",
    'Claude usage limit reached. Your limit will reset at 5pm.',
    "You've reached your weekly limit",
    'API Error: Rate limit exceeded',
    'Quota exhausted'
  ])('treats "%s" as a quota error without a status', (text) => {
    const err = classifyClaudeResultError({ is_error: true, result: text })
    expect(err.code).toBe('quota-exceeded')
    expect(err.status).toBeUndefined()
  })

  it('names the subtype when the result text is empty', () => {
    expect(classifyClaudeResultError({ is_error: true, subtype: 'error_max_turns', result: '' })).toEqual({
      code: 'unknown',
      message: 'Claude Code session failed (error_max_turns)'
    })
    expect(classifyClaudeResultError({ is_error: true }).message).toBe('Claude Code session failed (unknown error)')
  })
})
