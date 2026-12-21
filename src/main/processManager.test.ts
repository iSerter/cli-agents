import { describe, it, expect, vi } from 'vitest'
import { ProcessManager, type TerminationStep } from './processManager'

const NODE = process.execPath

// The ladder default is 2s → 2s → kill. Most of these tests use compressed
// ladders so they run fast without weakening what we assert. We also crank
// per-test timeouts above the worst-case ladder + grace.

describe('ProcessManager', () => {
  it('fires SIGINT → SIGTERM → SIGKILL in order when the process ignores earlier signals', { timeout: 8000 }, async () => {
    const pm = new ProcessManager()
    // A node script that ignores SIGINT and SIGTERM but stays alive on an interval.
    const code = `
      process.on('SIGINT', () => { /* ignored */ });
      process.on('SIGTERM', () => { /* ignored */ });
      setInterval(() => {}, 1000);
    `
    const signalsSeen: NodeJS.Signals[] = []
    const ladder: TerminationStep[] = [
      { signal: 'SIGINT', delayMs: 150 },
      { signal: 'SIGTERM', delayMs: 150 },
      { signal: 'SIGKILL', delayMs: 0 }
    ]
    const managed = pm.spawn({ binary: NODE, args: ['-e', code], cwd: process.cwd(), terminationLadder: ladder })
    const realKill = managed.child.kill.bind(managed.child)
    managed.child.kill = ((sig?: NodeJS.Signals | number) => {
      if (typeof sig === 'string') signalsSeen.push(sig)
      return realKill(sig)
    }) as typeof managed.child.kill
    await new Promise((r) => setTimeout(r, 200))
    await managed.cancel()
    const result = await managed.exit
    expect(signalsSeen).toEqual(['SIGINT', 'SIGTERM', 'SIGKILL'])
    expect(result.code === null || result.code === 0 || result.signal === 'SIGKILL').toBe(true)
  })

  it('caller AbortSignal.abort() triggers the ladder', { timeout: 8000 }, async () => {
    const pm = new ProcessManager()
    const ac = new AbortController()
    const ladder: TerminationStep[] = [
      { signal: 'SIGINT', delayMs: 100 },
      { signal: 'SIGTERM', delayMs: 100 },
      { signal: 'SIGKILL', delayMs: 0 }
    ]
    const managed = pm.spawn({
      binary: NODE,
      args: ['-e', 'setInterval(()=>{}, 1000);'],
      cwd: process.cwd(),
      signal: ac.signal,
      terminationLadder: ladder
    })
    await new Promise((r) => setTimeout(r, 30))
    ac.abort()
    const result = await managed.exit
    // Should have exited via signal (SIGINT honored by node) — code null, signal set.
    expect(result.code === null || result.signal !== null).toBe(true)
  })

  it('wall-clock timeout triggers the ladder', { timeout: 8000 }, async () => {
    const pm = new ProcessManager()
    const managed = pm.spawn({
      binary: NODE,
      args: ['-e', 'setInterval(()=>{}, 1000);'],
      cwd: process.cwd(),
      timeoutMs: 150,
      terminationLadder: [
        { signal: 'SIGINT', delayMs: 50 },
        { signal: 'SIGTERM', delayMs: 50 },
        { signal: 'SIGKILL', delayMs: 0 }
      ]
    })
    const result = await managed.exit
    expect(result.code === null || result.signal !== null).toBe(true)
    expect(result.timedOut).toBe(true)
  })

  it('does not report a timeout for a process that exits on its own or is cancelled', { timeout: 8000 }, async () => {
    const pm = new ProcessManager()
    const quick = pm.spawn({ binary: NODE, args: ['-e', 'process.exit(0)'], cwd: process.cwd(), timeoutMs: 5000 })
    expect(await quick.exit).toMatchObject({ code: 0, timedOut: false })

    const cancelled = pm.spawn({
      binary: NODE,
      args: ['-e', 'setInterval(()=>{}, 1000);'],
      cwd: process.cwd(),
      timeoutMs: 5000,
      terminationLadder: [{ signal: 'SIGKILL', delayMs: 0 }]
    })
    await cancelled.cancel()
    expect((await cancelled.exit).timedOut).toBe(false)
  })

  it('cancel() is idempotent — second call does not re-fire the ladder', { timeout: 8000 }, async () => {
    const pm = new ProcessManager()
    const managed = pm.spawn({
      binary: NODE,
      args: ['-e', 'setInterval(()=>{}, 1000);'],
      cwd: process.cwd(),
      terminationLadder: [
        { signal: 'SIGINT', delayMs: 50 },
        { signal: 'SIGTERM', delayMs: 50 },
        { signal: 'SIGKILL', delayMs: 0 }
      ]
    })
    const killSpy = vi.fn(managed.child.kill.bind(managed.child))
    managed.child.kill = killSpy as typeof managed.child.kill
    await new Promise((r) => setTimeout(r, 30))
    await Promise.all([managed.cancel(), managed.cancel(), managed.cancel()])
    const result = await managed.exit
    // We expect at most one ladder pass — 1 to 3 kill calls depending on how quickly
    // the child exits. A second cancel() must not start a fresh ladder, so kills ≤ 3.
    expect(killSpy.mock.calls.length).toBeLessThanOrEqual(3)
    expect(killSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(result.code === null || result.signal !== null).toBe(true)
  })

  it('forwards stdout and stderr lines to the sink in order', { timeout: 5000 }, async () => {
    const pm = new ProcessManager()
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    const code = `
      process.stdout.write('one\\n');
      process.stdout.write('two\\n');
      process.stderr.write('err-one\\n');
      process.stdout.write('three\\n');
      process.stderr.write('err-two\\n');
    `
    const managed = pm.spawn(
      { binary: NODE, args: ['-e', code], cwd: process.cwd() },
      {
        onStdoutLine: (line) => stdoutLines.push(line),
        onStderrLine: (line) => stderrLines.push(line)
      }
    )
    await managed.exit
    expect(stdoutLines).toEqual(['one', 'two', 'three'])
    expect(stderrLines).toEqual(['err-one', 'err-two'])
  })

  it('overrides $PWD to match the spawn cwd', { timeout: 5000 }, async () => {
    // Bun-based CLIs (opencode, claude-code) read $PWD to find the project
    // root; if we let it inherit, they operate in the parent CLI process's dir
    // and produce no useful output for the requested project.
    const pm = new ProcessManager()
    const lines: string[] = []
    const tmp = require('os').tmpdir()
    const managed = pm.spawn(
      { binary: NODE, args: ['-e', 'console.log(process.env.PWD)'], cwd: tmp },
      { onStdoutLine: (line) => lines.push(line) }
    )
    await managed.exit
    expect(lines[0]).toBe(tmp)
  })

  it('caller-supplied env still wins over the PWD override', { timeout: 5000 }, async () => {
    const pm = new ProcessManager()
    const lines: string[] = []
    const tmp = require('os').tmpdir()
    const managed = pm.spawn(
      {
        binary: NODE,
        args: ['-e', 'console.log(process.env.PWD)'],
        cwd: tmp,
        env: { PWD: '/explicit/override' }
      },
      { onStdoutLine: (line) => lines.push(line) }
    )
    await managed.exit
    expect(lines[0]).toBe('/explicit/override')
  })

  it('hasActive() reflects lifecycle and clears after exit', { timeout: 5000 }, async () => {
    const pm = new ProcessManager()
    expect(pm.hasActive()).toBe(false)
    const managed = pm.spawn({
      binary: NODE,
      args: ['-e', 'process.exit(0);'],
      cwd: process.cwd()
    })
    expect(pm.hasActive()).toBe(true)
    await managed.exit
    // Give the post-exit cleanup a tick.
    await new Promise((r) => setTimeout(r, 10))
    expect(pm.hasActive()).toBe(false)
  })
})
