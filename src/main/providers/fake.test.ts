import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeProvider } from './fake'

const req = (model?: string) => ({
  cwd: '/w',
  prompt: 'go',
  model,
  signal: new AbortController().signal,
  onEvent: () => {}
})

describe('FakeProvider', () => {
  it('replays steps in order and records each call', async () => {
    const fake = new FakeProvider([{ output: { n: 1 } }, { output: { n: 2 } }])
    expect((await fake.run(req())).structuredOutput).toEqual({ n: 1 })
    expect((await fake.run(req('x'))).structuredOutput).toEqual({ n: 2 })
    expect(fake.calls.map((c) => c.model)).toEqual([undefined, 'x'])
  })

  it('picks the step scripted for the requested model', async () => {
    const fake = new FakeProvider({
      steps: [
        { match: { model: 'a' }, error: { code: 'quota-exceeded', message: 'spent' } },
        { match: { model: 'b' }, output: { ok: true } }
      ]
    })
    expect((await fake.run(req('b'))).structuredOutput).toEqual({ ok: true })
    const a = await fake.run(req('a'))
    expect(a.error?.code).toBe('quota-exceeded')
    expect(a.exitCode).toBe(1)
  })

  it('fails like a crashed CLI when nothing is left to replay', async () => {
    const res = await new FakeProvider([]).run(req('z'))
    expect(res.error?.code).toBe('subprocess-crashed')
  })

  it('loads a fixture file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-fixture-'))
    const file = path.join(dir, 'fixture.json')
    fs.writeFileSync(file, JSON.stringify({ steps: [{ output: { from: 'file' } }] }))
    expect((await new FakeProvider(file).run(req())).structuredOutput).toEqual({ from: 'file' })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('blocks writeFiles by default in read-only mode and writes files in write mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-files-'))
    const blocked = new FakeProvider([{ output: 'done', writeFiles: { 'index.html': '<h1>hi</h1>' } }])
    const blockedRes = await blocked.run({ ...req(), cwd: dir })
    expect(blockedRes.error?.code).toBe('file-write-blocked')
    expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(false)

    const fake = new FakeProvider([{ output: 'done', writeFiles: { 'index.html': '<h1>hi</h1>', 'sub/note.txt': 'x' } }])
    const res = await fake.run({ ...req(), cwd: dir, mode: 'write' })
    expect(res.structuredOutput).toBe('done')
    expect(res.text).toBe('done')
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf-8')).toBe('<h1>hi</h1>')
    expect(fs.readFileSync(path.join(dir, 'sub/note.txt'), 'utf-8')).toBe('x')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('refuses writeFiles paths outside the working directory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-agents-fake-files-'))
    const outside = new FakeProvider([{ writeFiles: { '../escape.txt': 'x' } }])
    await expect(outside.run({ ...req(), cwd: dir })).rejects.toThrow('must be relative')
    const absolute = new FakeProvider([{ writeFiles: { '/tmp/escape.txt': 'x' } }])
    await expect(absolute.run({ ...req(), cwd: dir })).rejects.toThrow('must be relative')
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
