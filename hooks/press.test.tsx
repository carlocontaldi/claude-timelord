import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const BAND = {
  plugin: 'timelord',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: {
    hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 14, bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 14 }, view: {}, rows: [],
  },
} as const // fmt: skip

const DIR = '/home/t/.claude/timelord'
const HELD = `${DIR}/held/sess-1234`
const INFLIGHT = `${DIR}/inflight/sess-1234.json`
const STATE = `${DIR}/sessions/sess-1234.json`
const HOUR_MS = 3_600_000

type Engine = {
  files: Map<string, string>; store: Map<string, unknown>; runs: string[][]; aborted: string[]; submitted: string[]; toasts: string[]
  failing: Set<string>; appended: string[]; refusal: { reason?: string }; logs: string[]; notices: string[]; clock: { nowMs: number }
  missing: Set<string>; absent: Set<string>; env: Map<string, string>; slowWaitFailures: { count: number }
  stall: { on: boolean; release?: () => void }; slowWrites: Set<string>
} // fmt: skip

// Stands in for the engine and the file system: each `$` call the mod makes is answered here.
// On Windows the engine hands `$.fs` an absolute path, so '/home/t/x' arrives as 'D:\\home\\t\\x': one key form for both.
class Files extends Map<string, string> {
  static key = (path: string) => path.replaceAll('\\', '/').replace(/^[A-Za-z]:(?=\/)/, '')
  override get(path: string) {
    return super.get(Files.key(path))
  }
  override set(path: string, text: string) {
    return super.set(Files.key(path), text)
  }
  override has(path: string) {
    return super.has(Files.key(path))
  }
  override delete(path: string) {
    return super.delete(Files.key(path))
  }
}

function fakeEngine(on: Parameters<TestBody>[1]): Engine {
  const files = new Files()
  const store = new Map<string, unknown>([['showNote', true]]) // most tests type in the note field, hidden by default
  const runs: string[][] = []
  const aborted: string[] = []
  const submitted: string[] = []
  const toasts: string[] = []
  const failing = new Set<string>()
  const appended: string[] = []
  const refusal: { reason?: string } = {}
  const logs: string[] = []
  const notices: string[] = []
  const clock = { nowMs: 1_800_000_000_000 }
  const missing = new Set<string>() // interpreters that fail the mod's Python check
  const absent = new Set<string>() // programs not installed: the engine rejects the run, as 2.1.333 does
  const slowWaitFailures = { count: 0 } // waits that fail only after a while, as one the run timeout ends
  const slowWrites = new Set<string>() // files whose write lands only after other work has run, as on a slow disk
  const env = new Map([['HOME', '/home/t']])
  const stall: { on: boolean; release?: () => void } = { on: false } // a note the engine has not yet let into the turn
  let isTurnRunning = false
  on('turn.start', (_, e) => {
    isTurnRunning = e.agentId === undefined || isTurnRunning
    return { turnId: e.turnId }
  })
  on('turn.complete', (_, e) => {
    if (e.agentId === undefined) isTurnRunning = false
    return { text: e.answer }
  })
  on('turn.abort', (_, e) => {
    aborted.push(e.turnId)
    return { value: undefined }
  })
  on('session.stop', (_, e) => ({ isTurnRunning: e.isTurnRunning }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('process.hookEnv', () => ({ value: { CLAUDE_CODE_SESSION_ID: 'sess-1234', CLAUDE_PID: '4242' } }))
  on('env.get', (_, e) => ({ value: env.get(e.name) }))
  // The helper's file commands act on `files`, as `timelordctl rm`, `mv`, `append` and `wait-held` act on the disk.
  on('process.run', async (_, e) => {
    const argv = [...e.argv]
    runs.push(argv)
    if (absent.has(argv[0]!)) throw new Error(`ENOENT: Executable not found in $PATH: "${argv[0]}"`)
    const answer = (exitCode: number, stdout: string) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv.includes('-c')) return answer(missing.has(argv[0]!) ? 9009 : 0, 'True\n')
    const [command, ...rest] = argv.slice(argv.findIndex(arg => arg.endsWith('timelordctl.py')) + 1)
    if (command === 'wait-held') await new Promise(resolve => setTimeout(resolve, 2)) // gives the test's presses a turn
    if (command === 'wait-held' && slowWaitFailures.count > 0) {
      slowWaitFailures.count -= 1
      clock.nowMs += 2000
      if (slowWaitFailures.count === 0) files.delete(rest[1]!) // the person resumes during the third wait
      return answer(1, '')
    }
    if (command === 'rm') {
      await new Promise(resolve => setTimeout(resolve, 1)) // a real rm is a process: other work runs first
      rest.forEach(path => files.delete(path))
    }
    if (command === 'mv' && files.has(rest[0]!)) {
      files.set(rest[1]!, files.get(rest[0]!) ?? '')
      files.delete(rest[0]!)
    }
    if (command === 'append') {
      const lines = rest[1] === '--' ? rest.slice(2) : rest.slice(1) // a note may start with "-"; the helper takes lines after --
      files.set(rest[0]!, `${files.get(rest[0]!) ?? ''}${lines.map(line => `${line}\n`).join('')}`)
    }
    return answer(failing.has(command ?? '') ? 1 : 0, '123\n')
  })
  on('command.register', () => ({ value: { command: 'timelord' } }))
  on('tool.call', (_, e, next) => (e.tool === 'AskUserQuestion' ? next(e) : { result: {}, text: 'ok' })) // a test answers questions
  on('session.append', (_, e, next) => {
    const [block] = e.message.content
    const text = block?.type === 'text' ? block.text : ''
    if (e.message.type === 'system') {
      notices.push(text)
      return next(e)
    }
    if (refusal.reason) return { deny: refusal.reason }
    appended.push(text)
    return next(e)
  })
  on('prompt.submit', (_, e) => {
    if (failing.has('prompt')) throw new Error('queue full')
    if (e.origin?.kind === 'plugin' && e.origin.asUser && e.wait === false && isTurnRunning) {
      // The person's words enter the running turn at its next step: the row the model reads.
      if (refusal.reason) return { drop: refusal.reason }
      if (stall.on) {
        return new Promise(resolve => {
          stall.release = () => {
            appended.push(e.text)
            resolve({ text: e.text })
          }
        })
      }
      appended.push(e.text)
      return { text: e.text }
    }
    submitted.push(e.text)
    return { text: e.text }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => {
    const text = files.get(e.path) ?? ''
    if (e.offset === undefined && e.length === undefined && text.length > 4 * 1024 * 1024) throw new Error('read refused: over 4 MiB')
    return { value: e.offset === undefined && e.length === undefined ? text : text.slice(e.offset ?? 0, e.length === undefined ? undefined : (e.offset ?? 0) + e.length) }
  })
  on('fs.stat', (_, e) => {
    if (!files.has(e.path)) throw new Error(`stat ${e.path} failed: ENOENT`)
    return { value: { name: e.path.split('/').pop() ?? '', kind: 'file', size: (files.get(e.path) ?? '').length, mtimeMs: 0, isLink: false } }
  })
  on('fs.write', async (_, e) => {
    if (failing.has(Files.key(e.path))) throw new Error('disk full')
    if (slowWrites.has(Files.key(e.path))) await new Promise(resolve => setTimeout(resolve, 50))
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('clock.now', () => ({ value: clock.nowMs }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return { files, store, runs, aborted, submitted, toasts, failing, appended, refusal, logs, notices, clock, missing, absent, env, slowWaitFailures, stall, slowWrites }
}

// The tick runs as fast as the event loop lets it; under load one pass can take longer than a fixed wait.
async function until(check: () => boolean, ms = 2000): Promise<void> {
  for (const deadline = Date.now() + ms; !check() && Date.now() < deadline; ) await new Promise(resolve => setTimeout(resolve, 5))
}

function helperCalls(engine: Engine, command: string): string[][] {
  return engine.runs.filter(argv => argv[1]?.endsWith('timelordctl.py') && argv[2] === command)
}

test('sliding harder from Play enters Hold and sets the hold', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'harder' })

  expect(engine.files.has(HELD)).toBe(true)
  expect((await ui.find({ key: 'hold' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

const LAST_CALL = '/home/t/.claude/last-call/sess-1234.json'
const LAST_CALL_PROMPT = '/home/t/.claude/last-call/sess-1234.prompt.md'
const LAST_CALL_START = 'Last call, a note from the user sent by Timelord: usage limit almost reached.\n'
const windowAt = (kind: string, percentUsed: number, resetsAt = '2027-01-15T08:00:00.000Z') => ({ kind, percentUsed, resetsAt })
const measured = (...rateLimits: ReturnType<typeof windowAt>[]) => ({ context: { window: 200_000 }, rateLimits, changed: ['rateLimits' as const] })
const fiveHourAt = (percentUsed: number) => measured(windowAt('five_hour', percentUsed))
const lastCall = (engine: Engine) => JSON.parse(engine.files.get(LAST_CALL) ?? '{}')
const settleNotes = () => new Promise(resolve => setTimeout(resolve, 5)) // a note's send is not awaited: let it reach the engine
const lastCallEntered = (engine: Engine) => until(() => engine.appended.length > 0 && engine.files.has(LAST_CALL)) // and its marker follows

test('a working session gets Last call once when a usage window reaches 99%', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(fiveHourAt(98.9))
  await settleNotes()
  const before = [...engine.appended]
  await $.session.measure(fiveHourAt(99))
  await $.session.measure(fiveHourAt(99.6))
  await lastCallEntered(engine)

  expect(before).toEqual([])
  expect(engine.appended).toHaveLength(1)
  expect(engine.appended[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(lastCall(engine)).toMatchObject({ kind: 'five_hour', percentUsed: 99, cwd: '/w', choice: 'ask' })
  expect(engine.toasts).toContain('Last call: 5-hour limit at 99%. Claude is being told to save its work.')
  expect(engine.logs.some(line => line.startsWith('📨 Last call note sent to the conversation: Save your progress now'))).toBe(true)
  expect(engine.files.has(INFLIGHT)).toBe(false) // not a note of yours: nothing to warn about if the session ends
  expect(engine.files.get(`${DIR}/usage.jsonl`)?.trim().split('\n')).toHaveLength(3)
})

test('the weekly window gets its own Last call at 99% while the 5-hour one is far from it', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(measured(windowAt('five_hour', 40), windowAt('seven_day', 99, '2027-01-19T08:00:00.000Z')))
  await lastCallEntered(engine)

  expect(engine.appended).toHaveLength(1)
  expect(lastCall(engine)).toMatchObject({ kind: 'seven_day', resetsAt: '2027-01-19T08:00:00.000Z' })
  expect(engine.toasts).toContain('Last call: weekly limit at 99%. Claude is being told to save its work.')
})

const WEEK_RESET = '2027-01-19T08:00:00.000Z'
const EDGE_FILE = `${DIR}/weekly-edge.json`
const both = (fiveHour: number, weekly: number, fiveHourReset?: string) =>
  measured(windowAt('five_hour', fiveHour, fiveHourReset), windowAt('seven_day', weekly, WEEK_RESET))

test('with decimal readings the weekly window fires where it keeps the 5-hour room', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('weeklyRatio', { k: 6.25, span: 11, week: WEEK_RESET })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(both(60.5, 99.7)) // 99.7 < 100 - 1 / 6.25, floored to 99.8
  await settleNotes()
  const at997 = [...engine.appended]
  await $.session.measure(both(61, 99.8))
  await lastCallEntered(engine)

  expect(at997).toEqual([])
  expect(engine.appended).toHaveLength(1)
  expect(lastCall(engine).kind).toBe('seven_day')
})

test('the weekly Last call waits 4 five-hour points after the weekly reading turns 99', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('weeklyRatio', { k: 5.9, span: 11, week: WEEK_RESET })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(both(40, 98))
  await $.session.measure(both(40, 99))
  await $.session.measure(both(43, 99))
  await settleNotes()
  const at43 = [...engine.appended]
  await $.session.measure(both(44, 99))
  await lastCallEntered(engine)

  expect(at43).toEqual([])
  expect(engine.appended).toHaveLength(1)
  expect(lastCall(engine)).toMatchObject({ kind: 'seven_day', percentUsed: 99 })
  expect(JSON.parse(engine.files.get(EDGE_FILE) ?? '{}')).toMatchObject({ fiveHour: 40, weekly: 99, weeklyResetsAt: WEEK_RESET })
})

test('a weekly crossing another session saw counts too', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('weeklyRatio', { k: 5.9, span: 11, week: WEEK_RESET })
  const edge = { fiveHour: 40, weekly: 99, fiveHourResetsAt: '2027-01-15T08:00:00.000Z', weeklyResetsAt: WEEK_RESET }
  engine.files.set(EDGE_FILE, JSON.stringify(edge))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(both(43, 99))
  await settleNotes()
  const at43 = [...engine.appended]
  await $.session.measure(both(44, 99))
  await lastCallEntered(engine)

  expect(at43).toEqual([])
  expect(engine.appended).toHaveLength(1)
})

test('the weekly Last call fires at once when the 5-hour window reset after the crossing', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('weeklyRatio', { k: 5.9, span: 11, week: WEEK_RESET })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(both(40, 98))
  await $.session.measure(both(40, 99))
  await $.session.measure(both(1, 99, '2027-01-15T13:00:00.000Z'))
  await lastCallEntered(engine)

  expect(engine.appended).toHaveLength(1)
})

test('the ratio of the windows is learned between weekly crossings and kept from the longest span', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  for (const [fiveHour, weekly] of [[27, 4], [28, 5], [50, 8], [93, 15], [94, 16]]) await $.session.measure(both(fiveHour, weekly))
  const learned = engine.store.get('weeklyRatio')
  engine.store.set('weeklyRatio', { k: 6.2, span: 20, week: WEEK_RESET })
  for (const [fiveHour, weekly] of [[0, 20], [1, 21], [30, 26], [31, 27]]) await $.session.measure(both(fiveHour, weekly, '2027-01-15T13:00:00.000Z'))

  expect(learned).toEqual({ k: 65 / 11, span: 11, week: WEEK_RESET })
  expect(engine.store.get('weeklyRatio')).toEqual({ k: 6.2, span: 20, week: WEEK_RESET }) // a shorter span keeps it
})

test('a new week replaces the ratio once its own span is long enough', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('weeklyRatio', { k: 6.2, span: 20, week: '2027-01-12T08:00:00.000Z' })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  for (const [fiveHour, weekly] of [[10, 1], [11, 2], [34, 5], [35, 6]]) await $.session.measure(both(fiveHour, weekly))

  expect(engine.store.get('weeklyRatio')).toEqual({ k: 23 / 4, span: 4, week: WEEK_RESET })
})

test('an idle session with no running agent is not told, and its next working turn is though no whole point moves', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await $.session.measure(fiveHourAt(99.2))
  await settleNotes()
  const whileIdle = [...engine.appended]
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure({ ...fiveHourAt(99.3), changed: ['context' as const] })
  await lastCallEntered(engine)

  expect(whileIdle).toEqual([])
  expect(engine.appended).toHaveLength(1)
  expect(engine.files.get(`${DIR}/usage.jsonl`)?.trim().split('\n')).toHaveLength(1) // a reading is logged when it moves
})

test('a turn that starts above 99% gets Last call at its first step, with no measure in between', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000 }, rateLimits: [windowAt('five_hour', 99.2)] } }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.session.measure(fiveHourAt(99.2)) // seen while idle, from a request outside any turn

  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($)
  await lastCallEntered(engine) // from the step hook the send waits for the tick

  expect(engine.appended).toHaveLength(1)
  expect(engine.appended[0]?.startsWith(LAST_CALL_START)).toBe(true)
})

test('the Last call percentage is an option', { options: { last_call_percent: 95 } }, async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(fiveHourAt(95))
  await lastCallEntered(engine)

  expect(engine.appended).toHaveLength(1)
})

test('a Last call percentage of 0 turns it off', { options: { last_call_percent: 0 } }, async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(fiveHourAt(100))

  expect(engine.appended).toEqual([])
})

test('Sonnet and Haiku get numbered steps, other models the goal', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($) // the helper's step runs on haiku

  await $.session.measure(fiveHourAt(99))
  await until(() => engine.appended.length === 1)
  await $.session.measure(measured(windowAt('seven_day', 99)))
  await until(() => engine.appended.length === 2)
  for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 1, model: 'claude-opus-5-5', messageCount: 3 })) continue
  await $.session.measure(measured(windowAt('seven_day', 99.5, '2027-01-22T08:00:00.000Z')))
  await until(() => engine.appended.length === 3)

  expect(engine.appended[0]).toContain('Do these steps, then stop. Do not finish the task.')
  expect(engine.appended[1]).toContain('Do these steps, then stop.')
  expect(engine.appended[2]).toContain('Save your progress now')
})

test('running subagents get their own Last call note', async ($, on) => {
  const engine = fakeEngine(on)
  const sent: { to: unknown; text: string }[] = []
  const agent = (id: string, status: string) => ({ id, description: 'task', type: 'general-purpose', status, kind: 'local_agent' })
  on('agent.list', () => ({ value: [agent('sub-1', 'running'), agent('sub-2', 'completed')] }))
  on('session.send', (_, e) => {
    sent.push({ to: e.to, text: e.text })
    return { isDelivered: true }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(fiveHourAt(99))
  await until(() => sent.length > 0)

  expect(sent.map(message => message.text)).toEqual(['Usage limit almost reached. Stop now: return what you have, marked incomplete, and what is left. Start nothing new.'])
  expect(JSON.stringify(sent[0]?.to)).toContain('sub-1')
  expect(engine.appended).toHaveLength(1)
})

test('a refused Last call note is sent again at the next reading', async ($, on) => {
  const engine = fakeEngine(on)
  engine.refusal.reason = 'a policy forbids it'
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(99))
  await settleNotes()
  const whileRefused = [...engine.appended]

  engine.refusal.reason = undefined
  await $.session.measure(fiveHourAt(99.1))
  await until(() => engine.appended.length > 0)

  expect(whileRefused).toEqual([])
  expect(engine.appended).toHaveLength(1)
})

test('a window with no reset time gets no Last call', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure({ ...fiveHourAt(99), rateLimits: [{ kind: 'five_hour', percentUsed: 99.5 }] })
  await settleNotes()
  const without = [...engine.appended]
  await $.session.measure(measured({ kind: 'five_hour', percentUsed: 99.5 } as never, windowAt('seven_day', 99)))
  await lastCallEntered(engine)

  expect(without).toEqual([])
  expect(lastCall(engine).kind).toBe('seven_day') // the window that has one is still told
})

test('a note that no request has carried yet asks nothing until a turn that carried it ends', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'ok')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(99)) // during the turn's last answer: no request after it

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  const afterFirst = asked.length
  await $.turn.start({ turnId: 'turn-2', text: 'next' })
  await step($)
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(afterFirst).toBe(0)
  expect(asked).toHaveLength(1)
})

test('an automatic Last call note that entered after the last request is sent again as a prompt', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'done')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(99))
  await lastCallEntered(engine)

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => engine.submitted.length > 0)

  expect(engine.submitted).toHaveLength(1)
  expect(engine.submitted[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(asked).toEqual([])
})

test('a Last call note Claude Code holds back ends the turn at the next step, and the note starts the next turn', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  engine.stall.on = true // as the VS Code panel does: the plugin's prompt waits for the turn to end
  await $.session.start({ cwd: '/w', surface: null, isInteractive: true } as never)
  const panel = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(99))
  await until(() => engine.stall.release !== undefined)

  await step($)
  expect(engine.aborted).toEqual(['turn-1'])
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  engine.stall.release?.()
  await until(() => engine.files.has(LAST_CALL))
  await $.turn.start({ turnId: 'turn-2', text: engine.appended[0] ?? '' })
  await step($)
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'Saved.', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.toasts).toContain('Last call: Claude Code holds the note until the turn ends, so Timelord ended the turn at this step.')
  expect(engine.aborted).toEqual(['turn-1'])
  expect(asked).toHaveLength(1)
  await panel.unmount()
})

test('a Ring whose note Claude Code holds back is not cancelled by the turn Timelord ends for it', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: null, isInteractive: true } as never)
  const panel = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await until(() => engine.stall.release !== undefined)

  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  engine.stall.release?.()
  await until(() => engine.files.has(LAST_CALL))
  await $.turn.start({ turnId: 'turn-2', text: engine.appended[0] ?? '' })
  await step($)
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'Saved.', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.aborted).toEqual(['turn-1'])
  expect(asked).toHaveLength(1)
  await panel.unmount()
})

test('a session whose requests are large gets Last call early, when its last point would hold fewer than six', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(95))
  await steps($, 5)
  await $.session.measure(fiveHourAt(96))
  await steps($, 5)
  await $.session.measure(fiveHourAt(97))
  await steps($, 5)
  await settleNotes()
  const before = [...engine.appended]

  await $.session.measure(fiveHourAt(98))
  await lastCallEntered(engine)

  expect(before).toEqual([])
  expect(engine.appended[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(engine.toasts).toContain('Last call: 5-hour limit at 98% (early, so the save fits). Claude is held until you answer.')
})

test('a session whose requests are small still gets Last call at 99%', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(96))
  await steps($, 30)
  await $.session.measure(fiveHourAt(97))
  await steps($, 30)
  await $.session.measure(fiveHourAt(98))
  await settleNotes()
  expect(engine.appended).toEqual([])

  await $.session.measure(fiveHourAt(99))
  await lastCallEntered(engine)
  expect(engine.appended[0]?.startsWith(LAST_CALL_START)).toBe(true)
})

// One point of the 5-hour window spent by `main` main requests and one request of each agent, `points` times from `from`.
async function spendPoints($: Parameters<TestBody>[0], from: number, points: number, main: number, agents: string[] = []) {
  for (let percent = from; percent < from + points; percent++) {
    await steps($, main)
    for (const agent of agents) await step($, agent)
    await $.session.measure(fiveHourAt(percent + 1))
  }
}

test("a background agent's requests count in what a point costs, so they do not bring Last call early", async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(94))
  for (let percent = 94; percent < 98; percent++) {
    await step($)
    for (let request = 0; request < 10; request++) await step($, 'sub-1')
    await $.session.measure(fiveHourAt(percent + 1))
  }
  await settleNotes()

  expect(engine.appended).toEqual([])
})

test('the requests running agents send to stop are part of the save, so Last call comes at 97% for them', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(94))
  await spendPoints($, 94, 2, 2, ['sub-1', 'sub-2', 'sub-3'])
  await settleNotes()
  const before = [...engine.appended]

  await spendPoints($, 96, 1, 2, ['sub-1', 'sub-2', 'sub-3'])
  await lastCallEntered(engine)

  expect(before).toEqual([])
  expect(engine.toasts).toContain('Last call: 5-hour limit at 97% (early, so the save fits). Claude is held until you answer.')
})

test('a save that would not fit comes at most three points early', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(93))
  await spendPoints($, 93, 2, 1)
  await settleNotes()
  const before = [...engine.appended]

  await spendPoints($, 95, 1, 1)
  await lastCallEntered(engine)

  expect(before).toEqual([])
  expect(engine.toasts).toContain('Last call: 5-hour limit at 96% (early, so the save fits). Claude is held until you answer.')
})

// Three moves only this session spends, then two another session shares: the shared ones must not set the cost.
async function sharedMovesLeftOut($: Parameters<TestBody>[0], engine: Engine) {
  const otherSpends = () => {
    engine.clock.nowMs += 1000
    const row = JSON.stringify({ at: engine.clock.nowMs, sessionId: 'sess-other', limits: [] })
    engine.files.set(`${DIR}/usage.jsonl`, `${engine.files.get(`${DIR}/usage.jsonl`) ?? ''}${row}\n`)
  }
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(92))
  for (let percent = 93; percent <= 95; percent++) {
    engine.clock.nowMs += 1000
    await steps($, 3)
    await $.session.measure(fiveHourAt(percent))
  }
  for (let percent = 96; percent <= 97; percent++) {
    otherSpends()
    await step($)
    await $.session.measure(fiveHourAt(percent))
  }
  await settleNotes()
  const before = [...engine.appended]

  engine.clock.nowMs += 1000
  await steps($, 3)
  await $.session.measure(fiveHourAt(98))
  await lastCallEntered(engine)

  expect(before).toEqual([])
  expect(engine.toasts).toContain('Last call: 5-hour limit at 98% (early, so the save fits). Claude is held until you answer.')
}

test("points another session spends are left out of a point's cost: Last call comes at 98%, not at 97%", async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await sharedMovesLeftOut($, engine)
})

test('a usage.jsonl past the 4 MiB a whole read may take still shows the other session', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const old = `${JSON.stringify({ at: 0, sessionId: 'sess-old', limits: [], pad: 'x'.repeat(1000) })}\n`
  engine.files.set(`${DIR}/usage.jsonl`, old.repeat(4300))
  await sharedMovesLeftOut($, engine)
})

test('points another session moves far from the limit do not bring Last call early', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(50))
  await $.session.measure(fiveHourAt(51))
  await $.session.measure(fiveHourAt(52))
  await settleNotes()

  expect(engine.appended).toEqual([])
})

test('a live Steer note Claude Code holds back ends the turn at the next step, and the note starts the next turn', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: null, isInteractive: true } as never)
  const panel = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer use staging' })
  await until(() => engine.stall.release !== undefined)

  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  engine.stall.release?.()
  await settleNotes()

  expect(engine.aborted).toEqual(['turn-1'])
  expect(engine.toasts).toContain('Steer: Claude Code holds the note until the turn ends, so Timelord ended the turn at this step; the note starts the next one.')
  expect(engine.appended).toHaveLength(1)
  expect(engine.submitted).toEqual([]) // no "Go on.": the note is the next turn's prompt
  await panel.unmount()
})

test('in the terminal a held note is left to the engine: no turn is ended for it', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount(BAND)
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer use staging' })
  await until(() => engine.stall.release !== undefined)

  await step($)
  engine.stall.release?.() // the kit waits for the held prompt before the test ends
  await settleNotes()

  expect(engine.aborted).toEqual([])
  await band.unmount()
})

test('the turn a handed-over note starts is not ended again at its first step', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: null, isInteractive: true } as never)
  const panel = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer use staging' })
  await until(() => engine.stall.release !== undefined)
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  await $.turn.start({ turnId: 'turn-2', text: 'use staging' }) // the engine has not yet said the note entered
  await step($)
  engine.stall.release?.()
  await settleNotes()

  expect(engine.aborted).toEqual(['turn-1'])
  await panel.unmount()
})

test('points that move with no request of this session in between do not bring Last call early', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(96))
  await $.session.measure(fiveHourAt(97))
  await $.session.measure(fiveHourAt(98))
  await settleNotes()

  expect(engine.appended).toEqual([])
})

test('a Stop that cancels the request after Last call asks nothing until a request has carried the note', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'ok')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await $.session.measure(fiveHourAt(99))

  await ui.press({ key: 'stop' })
  await step($) // cancelled unsent: the note is in no request
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await new Promise(resolve => setTimeout(resolve, 20))
  const afterStop = asked.length
  await ui.press({ key: 'play' })
  await $.turn.start({ turnId: 'turn-2', text: 'Go on.' })
  await step($)
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.aborted).toEqual(['turn-1'])
  expect(afterStop).toBe(0)
  expect(asked).toHaveLength(1)
  await ui.unmount()
})

// `rows`, when given, are the turn's last rows; the newest of them is what the mod reads as the final reply.
const PROCEED_END = 'Save its work and stop now?'

// Answers the question before Last call with Save and stop, and records the one after it.
function lastCallWorld(on: Parameters<TestBody>[1], answer: string | undefined, finalText: string, rows = [{ role: 'assistant', text: finalText }]) {
  const asked: { question: string; options: string[] }[] = []
  on('session.messages', (_, e) => ({ value: rows.slice(-((e as { last?: number }).last ?? rows.length)).map(row => ({ ...row, toolUses: [] })) }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const [question] = e.questions
    if (question?.question.endsWith(PROCEED_END)) return { result: { questions: e.questions, answers: { [question.question]: 'Save and stop' } } }
    asked.push({ question: question?.question ?? '', options: question?.options.map(option => option.label) ?? [] })
    if (answer === undefined || !question) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [question.question]: answer } } }
  })
  return asked
}

test('when the turn ends after Last call, the answer to the question is kept for Goon', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Resume in a fresh session', 'Saved.\n/w/PROGRESS.md')
  engine.files.set('/w/PROGRESS.md', '# progress')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, new Date(Date.now() + 5 * 3_600_000).toISOString())))
  await lastCallEntered(engine)
  await step($) // the request that carries the note

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(asked[0]?.question).toMatch(/^Claude saved its work\. Your 5-hour limit resets (at|tomorrow at) \d\d:\d\d \(.+\)\. What then\?$/)
  expect(asked[0]?.options).toEqual(['Resume here (cache expired: costly, ≈45k tokens written again)', 'Resume in a fresh session', 'Leave it'])
  expect(lastCall(engine)).toMatchObject({ choice: 'fresh', progressPath: '/w/PROGRESS.md', isCacheWarm: false })
})

test('Leave it writes the prompt that goes on in a new session, copies it and says where it is', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  lastCallWorld(on, 'Leave it', 'Saved.\n/w/PROGRESS.md')
  const copied: string[] = []
  on('ui.copy', (_, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  engine.files.set('/w/PROGRESS.md', '# progress')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, new Date(Date.now() + 5 * 3_600_000).toISOString())))
  await lastCallEntered(engine)
  await step($)

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => engine.files.has(LAST_CALL_PROMPT))

  const prompt = engine.files.get(LAST_CALL_PROMPT) ?? ''
  expect(prompt).toContain('1. Read /w/PROGRESS.md: that session')
  expect(copied).toEqual([prompt.trimEnd()])
  await until(() => engine.toasts.some(toast => toast.startsWith('Left as it is.')))
  expect(engine.toasts).toContain(`Left as it is. A prompt to go on in a new session is on your clipboard and in ${LAST_CALL_PROMPT}; with Goon, /goon continue there fills it in.`)
})

test('Leave it on a surface whose clipboard does not take the prompt says only where the file is', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  lastCallWorld(on, 'Leave it', 'Saved.')
  on('ui.copy', () => ({ value: { isCopied: false, reason: 'no-surface' } }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, new Date(Date.now() + 5 * 3_600_000).toISOString())))
  await lastCallEntered(engine)
  await step($)

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => engine.toasts.some(toast => toast.startsWith('Left as it is.')))

  expect(engine.files.get(LAST_CALL_PROMPT)).toContain('That session named no progress file')
  expect(engine.toasts).toContain(`Left as it is. A prompt to go on in a new session is in ${LAST_CALL_PROMPT}; with Goon, /goon continue there fills it in.`)
})

test('a dismissed question leaves it, and a reset within the cache window marks Resume here as cheapest', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, undefined, 'I stopped.\n/w/PROGRESS.md') // named, but not on disk
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, new Date(Date.now() + 600_000).toISOString())))
  await lastCallEntered(engine)
  await step($) // the request that carries the note

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(asked[0]?.question).toMatch(/^Claude has stopped\. Your 5-hour limit resets (at|tomorrow at) /) // ten minutes ahead can be tomorrow
  expect(asked[0]?.options[0]).toBe('Resume here (cache still warm: cheapest)')
  expect(lastCall(engine)).toMatchObject({ choice: 'leave', isCacheWarm: true })
  expect(lastCall(engine).progressPath).toBeUndefined()
})

test('a turn the limit itself cut asks nothing: Goon handles that case', async ($, on) => {
  const engine = fakeEngine(on)
  const asked = lastCallWorld(on, 'Resume here', '')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(99))

  await $.turn.complete({ turnId: 'turn-1', reason: 'error', answer: '', durationMs: 5, isAborted: false })
  await new Promise(resolve => setTimeout(resolve, 20))

  expect(asked).toEqual([])
  expect(lastCall(engine).choice).toBe('ask')
})

const ASKING = `${DIR}/asking/sess-1234`

// The question before Last call waits for `world.answer`; the one after it is answered Leave it.
function proceedWorld(on: Parameters<TestBody>[1], finalText = 'Saved.') {
  const world = { asked: [] as string[], after: [] as string[], answer: undefined as ((label?: string) => void) | undefined }
  on('session.messages', () => ({ value: [{ role: 'assistant', text: finalText, toolUses: [] }] }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const [question] = e.questions
    const text = question?.question ?? ''
    if (!text.endsWith(PROCEED_END)) {
      world.after.push(text)
      return { result: { questions: e.questions, answers: { [text]: 'Leave it' } } }
    }
    world.asked.push(text)
    return new Promise(resolve => {
      world.answer = label => resolve(label === undefined ? { deny: 'dismissed' } : { result: { questions: e.questions, answers: { [text]: label } } })
    })
  })
  return world
}

test('an automatic Last call asks first; Keep working sends nothing, and the window is not asked about again', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)
  const whileAsking = engine.files.has(ASKING)
  world.answer?.('Keep working')
  await until(() => engine.toasts.some(toast => toast.startsWith('Last call dismissed')))
  await $.session.measure(measured(windowAt('five_hour', 99.6, LATER)))
  await settleNotes()

  expect(world.asked[0]).toMatch(/^Your 5-hour limit is at 99%\. Claude is held until you answer; with no answer, Claude saves its work (at|tomorrow at) \d\d:\d\d \(.+\)\. Save its work and stop now\?$/)
  expect(whileAsking).toBe(true)
  expect(world.asked).toHaveLength(1)
  expect(engine.appended).toEqual([])
  expect(engine.files.has(LAST_CALL)).toBe(false)
  expect(engine.files.has(ASKING)).toBe(false)
  expect(Object.keys(engine.store.get('lastCallTold') as object)).toEqual([`sess-1234 five_hour@${LATER}`])
})

test('a question still open when the session reloads is asked again', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.asked.length === 1)
  const first = world.answer

  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true }) // a reload: the dialog is gone
  await $.turn.start({ turnId: 'turn-2', text: 'Continue from where you left off.' })
  await $.session.measure(measured(windowAt('five_hour', 99.3, LATER)))
  await until(() => world.asked.length === 2)
  world.answer?.('Keep working')
  first?.('Keep working')
  await until(() => engine.toasts.some(toast => toast.startsWith('Last call dismissed')))

  expect(world.asked).toHaveLength(2)
})

test('a limit that stops the turn while the question is open drops the Last call: nothing is sent into it', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  await $.turn.complete({ turnId: 'turn-1', reason: 'error', answer: '', durationMs: 5, isAborted: false })
  world.answer?.('Save and stop')
  await settleNotes()

  expect(engine.toasts).toContain('Last call dropped: the limit stopped Claude first.')
  expect([...engine.appended, ...engine.submitted]).toEqual([])
  expect(engine.files.has(ASKING)).toBe(false)
  expect(engine.files.has(LAST_CALL)).toBe(false)
})

test('a window asked about before a reload is not asked about again', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  engine.store.set('lastCallTold', { [`sess-1234 five_hour@${LATER}`]: Date.parse(LATER), 'sess-other five_hour@x': 1 })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await settleNotes()

  expect(world.asked).toEqual([])
  expect(engine.appended).toEqual([])
})

test('Claude is held at its next step while asked; Save and stop cancels that step unsent and the note starts the next turn', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  const held = (async () => {
    for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 1, model: 'haiku', messageCount: 3 })) continue
  })()
  await until(() => helperCalls(engine, 'wait-held').some(argv => argv.includes(ASKING)))
  const whileHeld = { aborted: [...engine.aborted], appended: [...engine.appended] }
  world.answer?.('Save and stop')
  await held
  const beforeTurnEnd = [...engine.appended, ...engine.submitted]
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await until(() => engine.appended.length + engine.submitted.length > 0 && engine.files.has(LAST_CALL))
  const sent = [...engine.appended, ...engine.submitted]

  expect(whileHeld).toEqual({ aborted: [], appended: [] })
  expect(engine.aborted).toEqual(['turn-1'])
  expect(beforeTurnEnd).toEqual([]) // sent once the turn has ended, so it starts the next one
  expect(sent).toHaveLength(1)
  expect(sent[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(lastCall(engine)).toMatchObject({ kind: 'five_hour', choice: 'ask', isRing: false })
})

test('with no answer Last call goes ahead before the prompt cache runs out, and the question is withdrawn', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick, well inside the hour
  const early = [...engine.appended]

  engine.clock.nowMs += HOUR_MS - 60_000
  await lastCallEntered(engine)
  world.answer?.('Keep working') // too late: the question was withdrawn

  expect(early).toEqual([])
  expect(engine.appended).toHaveLength(1)
  expect(engine.toasts).toContain('Last call: no answer before the prompt cache would run out, so Claude saves its work now.')
  expect(engine.files.has(ASKING)).toBe(false)
})

test('a cache already cold when asked has nothing left to lose: no answer waits for the reset', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($) // its cache ran out long ago on the fake clock
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  engine.clock.nowMs += 2 * HOUR_MS
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick
  const beforeReset = [...engine.appended]
  engine.clock.nowMs += 3 * HOUR_MS
  await until(() => engine.toasts.includes('Last call dropped: your 5-hour limit has reset.'))
  world.answer?.('Save and stop')

  expect(world.asked[0]).toMatch(/with no answer, Claude keeps working once it resets (at|tomorrow at) \d\d:\d\d/)
  expect(beforeReset).toEqual([])
  expect(engine.files.has(LAST_CALL)).toBe(false)
})

test('a window that resets while the question is open drops the Last call', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, new Date(engine.clock.nowMs + 600_000).toISOString())))
  await until(() => world.answer !== undefined)

  engine.clock.nowMs += 600_000
  await until(() => engine.toasts.includes('Last call dropped: your 5-hour limit has reset.'))
  world.answer?.('Save and stop')
  await settleNotes()

  expect(engine.appended).toEqual([])
  expect(engine.files.has(LAST_CALL)).toBe(false)
})

test('a question dismissed with Esc, or with no one to ask, lets Last call go ahead', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  world.answer?.()
  await lastCallEntered(engine)

  expect(engine.appended[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(lastCall(engine).isRing).toBe(false)
})

function backgroundAgent(on: Parameters<TestBody>[1], status: 'running' | 'completed') {
  const sent: string[] = []
  on('agent.list', () => ({ value: [{ id: 'bg-1', description: 'task', type: 'general-purpose', status, kind: 'local_agent' }] as never }))
  on('session.send', (_, e) => {
    sent.push(e.text)
    return { isDelivered: true }
  })
  return sent
}

test('an idle session whose background agent reaches 99% is asked; Save and stop sends the note as a prompt', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const world = proceedWorld(on)
  const sentToAgent = backgroundAgent(on, 'running')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)
  const whileAsking = engine.files.has(ASKING)
  world.answer?.('Save and stop')
  await until(() => engine.submitted.length > 0 && sentToAgent.length > 0)
  await $.turn.start({ turnId: 'turn-1', text: engine.submitted[0] ?? '' })
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'Saved.', durationMs: 5, isAborted: false })
  await until(() => world.after.length > 0)

  expect(whileAsking).toBe(true)
  expect(engine.appended).toEqual([])
  expect(engine.submitted).toHaveLength(1)
  expect(engine.submitted[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(sentToAgent).toEqual(['Usage limit almost reached. Stop now: return what you have, marked incomplete, and what is left. Start nothing new.'])
  expect(world.after[0]).toMatch(/What then\?$/)
})

test('a Last call for a background agent, dismissed with Esc while idle, still sends the note as a prompt', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  backgroundAgent(on, 'running')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  world.answer?.()
  await until(() => engine.submitted.length > 0 && engine.files.has(LAST_CALL))

  expect(engine.submitted[0]?.startsWith(LAST_CALL_START)).toBe(true)
  expect(lastCall(engine)).toMatchObject({ choice: 'ask', isRing: false })
})

test('an idle session with a running background agent sends nothing on Keep working', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  const sentToAgent = backgroundAgent(on, 'running')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  world.answer?.('Keep working')
  await until(() => engine.toasts.some(toast => toast.startsWith('Last call dismissed')))

  expect([...engine.appended, ...engine.submitted, ...sentToAgent]).toEqual([])
  expect(Object.keys(engine.store.get('lastCallTold') as object)).toEqual([`sess-1234 five_hour@${LATER}`])
})

test('an idle session in Stop is not asked about a reading its agent sent before Stop held it; at Play it is', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  backgroundAgent(on, 'running')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'timelord', args: 'stop' })

  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await settleNotes()
  const inStop = [...world.asked]
  await $.command.run({ command: 'timelord', args: 'play' })
  await $.session.measure(measured(windowAt('five_hour', 99.2, LATER)))
  await until(() => world.asked.length > 0)

  expect(inStop).toEqual([])
  expect(world.asked).toHaveLength(1)
  expect(engine.submitted).toEqual([])
})

test('a Stop pressed while the idle question is open puts Last call off until Play: the Stop holds', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  backgroundAgent(on, 'running')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  await $.command.run({ command: 'timelord', args: 'stop' })
  world.answer?.('Save and stop')
  await until(() => engine.toasts.some(toast => toast.startsWith('Last call put off')))
  const inStop = { submitted: [...engine.submitted], isStopped: engine.files.has(`${DIR}/stopped/sess-1234`) }
  world.answer = undefined
  await $.command.run({ command: 'timelord', args: 'play' })
  await $.session.measure(measured(windowAt('five_hour', 99.3, LATER)))
  await until(() => world.answer !== undefined)

  expect(inStop).toEqual({ submitted: [], isStopped: true })
  expect(engine.files.has(LAST_CALL)).toBe(false)
  expect(world.asked).toHaveLength(2)
})

test('an idle session whose agents have all finished is not asked', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  backgroundAgent(on, 'completed')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await settleNotes()

  expect(world.asked).toEqual([])
  expect([...engine.appended, ...engine.submitted]).toEqual([])
})

test('Timelord\'s own question is not held by Hold', async ($, on) => {
  const engine = fakeEngine(on)
  const world = proceedWorld(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'hold' })
  await $.session.measure(measured(windowAt('five_hour', 99, LATER)))
  await until(() => world.answer !== undefined)

  world.answer?.('Keep working')
  await until(() => engine.toasts.some(toast => toast.startsWith('Last call dismissed')))

  expect(helperCalls(engine, 'wait-held').filter(argv => argv.includes(HELD))).toEqual([])
})

const RING_START = 'Last call, a note from the user sent by Timelord: the user asked you to save your work now.\n'
const ring = async ($: Parameters<TestBody>[0]) => (await $.command.run({ command: 'timelord', args: 'ring' })).text
const withUsage = (on: Parameters<TestBody>[1], ...rateLimits: ReturnType<typeof windowAt>[]) =>
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200_000 }, rateLimits } }))

test('/timelord ring in a working session sends the Last call note for the window closest to its limit', async ($, on) => {
  const engine = fakeEngine(on)
  withUsage(on, windowAt('five_hour', 40), windowAt('seven_day', 70, WEEK_RESET))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  const said = await ring($)
  await lastCallEntered(engine)

  expect(said).toBe('Ring: Claude will save its work at its next step. Your weekly limit is at 70%; you are asked what then once it stops.')
  expect(engine.appended).toHaveLength(1)
  expect(engine.appended[0]?.startsWith(RING_START)).toBe(true)
  expect(lastCall(engine)).toMatchObject({ kind: 'seven_day', percentUsed: 70, resetsAt: WEEK_RESET, cwd: '/w', choice: 'ask' })
})

test('after a Ring the turn that read the note ends with the same question as an automatic Last call', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Resume in a fresh session', 'Saved.\n/w/PROGRESS.md')
  engine.files.set('/w/PROGRESS.md', '# progress')
  withUsage(on, windowAt('five_hour', 62, new Date(Date.now() + 5 * 3_600_000).toISOString()))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)
  await step($) // the request that carries the note

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(asked[0]?.question).toMatch(/^Claude saved its work\. Your 5-hour limit resets (at|tomorrow at) \d\d:\d\d \(.+\)\. What then\?$/)
  expect(lastCall(engine)).toMatchObject({ choice: 'fresh', progressPath: '/w/PROGRESS.md' })
})

test('/timelord ring in an idle session sends the note as a prompt, and the turn it starts asks the question', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await ring($)
  await until(() => engine.submitted.length > 0) // a submit inside a command.run hook waits for the next tick
  const notedBeforeTurn = lastCall(engine).notedAt
  await new Promise(resolve => setTimeout(resolve, 5))
  await $.turn.start({ turnId: 'turn-1', text: engine.submitted[0] ?? '' })
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.appended).toEqual([])
  expect(engine.submitted).toHaveLength(1)
  expect(engine.submitted[0]?.startsWith(RING_START)).toBe(true)
  expect(asked).toHaveLength(1)
  expect(lastCall(engine).notedAt).toBeGreaterThan(notedBeforeTurn) // Goon drops a marker older than its turn
  expect(engine.files.get(`${DIR}/sessions/sess-1234.json`)).not.toContain('Last call')
})

test('/timelord ring with no usage reading only saves: no marker, no question', async ($, on) => {
  const engine = fakeEngine(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  const said = await ring($)
  await entered(engine)
  await ring($) // nothing is pending once the first note has entered, so a second Ring goes out
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await new Promise(resolve => setTimeout(resolve, 20))

  expect(said).toBe('Ring: Claude will save its work at its next step. There is no usage reading, so nothing is asked afterwards.')
  expect(engine.appended).toHaveLength(2)
  expect(engine.files.has(LAST_CALL)).toBe(false)
  expect(asked).toEqual([])
})

test('a second Ring while Claude saves ends the turn at its next step and asks, with no "Go on." after it', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  expect(await ring($)).toBe('Ring: Claude stops at its next step, and the question follows.')
  await step($) // cancelled unsent
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.aborted).toEqual(['turn-1'])
  expect(engine.appended).toHaveLength(1)
  expect(asked).toHaveLength(1)
  expect(engine.submitted).toEqual([])
})

const LATER = '2027-01-15T13:00:00.000Z' // after the fake clock, so a Ring's reset has not passed

async function steps($: Parameters<TestBody>[0], count: number) {
  for (let done = 0; done < count; done++) await step($)
}

test('the bell pressed twice while Claude saves ends the turn at its next step; one press says what a second does', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  await ui.press({ key: 'ring' })
  await step($)
  expect(engine.aborted).toEqual([])
  expect(engine.toasts).toContain('Claude is saving its work. Ring again to stop it at its next step and be asked now.')
  await ui.press({ key: 'ring' })
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.aborted).toEqual(['turn-1'])
  expect(asked).toHaveLength(1)
  await ui.unmount()
})

test('Claude that keeps working after the note gets eight requests; the ninth is cancelled and the question follows', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Still working.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  await steps($, 8)
  expect(engine.aborted).toEqual([])
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.aborted).toEqual(['turn-1'])
  expect(engine.toasts).toContain('Last call: Claude did not stop within 8 requests or 5 minutes of the note, so Timelord ended the turn.')
  expect(asked).toHaveLength(1)
  expect(engine.submitted).toEqual([]) // on Play, with no "Go on."
  expect(ringOf(engine)).not.toBe('pending')
})

test('the turn is also ended once five minutes have passed since a request first carried the note', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  lastCallWorld(on, 'Leave it', 'Still working.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  await step($)
  engine.clock.nowMs += 5 * 60_000
  await step($)
  expect(engine.aborted).toEqual([])
  engine.clock.nowMs += 1
  await step($)

  expect(engine.aborted).toEqual(['turn-1'])
})

test('time spent outside Play does not count against the five minutes Claude has to save', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  lastCallWorld(on, 'Leave it', 'Still working.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)
  await step($)

  await $.command.run({ command: 'timelord', args: 'hold' })
  engine.clock.nowMs += 10 * 60_000
  await $.command.run({ command: 'timelord', args: 'play' })
  await step($)

  expect(engine.aborted).toEqual([])
})

test('a turn that ends before any request carried the Ring note sends it again as a prompt, and that turn asks', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Done.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await until(() => engine.submitted.length > 0)
  expect(asked).toEqual([])
  await $.turn.start({ turnId: 'turn-2', text: engine.submitted[0] ?? '' })
  await step($)
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(engine.submitted).toHaveLength(1)
  expect(engine.submitted[0]?.startsWith(RING_START)).toBe(true)
  expect(asked).toHaveLength(1)
})

test('a note Claude answered before the mod marked it sent asks at once, and is not sent again', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const rows = [{ role: 'assistant', text: 'Saved.' }]
  const asked = lastCallWorld(on, 'Leave it', 'Saved.', rows)
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)
  rows.unshift({ role: 'user', text: `The user sent a new message while you were working: ${engine.appended[0]}` })

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'Saved.', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(asked).toHaveLength(1)
  expect(engine.submitted).toEqual([])
})

test('Esc before Claude read the Ring note cancels the Ring: no marker, nothing sent again', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', '')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await until(() => ringOf(engine) === 'idle')

  expect(engine.files.has(LAST_CALL)).toBe(false)
  expect(engine.toasts).toContain('Ring cancelled: the turn was stopped before Claude read the note.')
  expect(engine.submitted).toEqual([])
  expect(asked).toEqual([])
})

test('a Ring whose note the engine still holds after the turn is dropped a minute later', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  withUsage(on, windowAt('five_hour', 62, LATER))
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await until(() => engine.stall.release !== undefined)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick writes the state
  expect(ringOf(engine)).toBe('pending')

  engine.clock.nowMs += 60_000
  await until(() => ringOf(engine) === 'idle')

  expect(engine.toasts).toContain('Ring dropped: the note never reached Claude.')
  expect(engine.files.has(LAST_CALL)).toBe(false)
})

test('a Ring stuck with no turn ends at once when rung again', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  withUsage(on, windowAt('five_hour', 62, LATER))
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await until(() => engine.stall.release !== undefined)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })

  expect(await ring($)).toBe('Ring dropped: the note never reached Claude.')
  await until(() => ringOf(engine) === 'idle')
})
const entered = (engine: Engine, count = 1) => until(() => engine.appended.length >= count) // a note enters the turn at the next tick
const ringOf = (engine: Engine) => JSON.parse(engine.files.get(STATE) ?? '{}').ring
const settle = (engine: Engine) => (engine.clock.nowMs += 2000) // Play counts as settled after 2 s

test('/timelord ring outside Play reserves the Ring, and a second run cancels the reservation', async ($, on) => {
  const engine = fakeEngine(on)
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'hold' })

  expect(await ring($)).toBe('Ring reserved: it rings when Timelord is back on ▶️ Play. Ring again to cancel.')
  expect(ringOf(engine)).toBe('reserved')
  expect(await ring($)).toBe('Ring cancelled: it will not ring when Timelord is back on Play.')
  await $.command.run({ command: 'timelord', args: 'play' })
  settle(engine)
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick

  expect(ringOf(engine)).toBe('idle')
  expect(engine.appended).toEqual([])
})

test('a Ring reserved in Hold rings once Timelord is back on Play', async ($, on) => {
  const engine = fakeEngine(on)
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'hold' })
  await ring($)
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick in Hold

  expect(engine.appended).toEqual([])
  await $.command.run({ command: 'timelord', args: 'play' })
  settle(engine)
  await until(() => engine.appended.length > 0)

  expect(engine.appended[0]?.startsWith(RING_START)).toBe(true)
  expect(ringOf(engine)).toBe('pending')
  expect(engine.toasts.some(toast => toast.startsWith('Ring: Claude will save its work at its next step.'))).toBe(true)
})

test('a Ring reserved in Stop waits for Go on., then exactly one question follows the turn that carried the note', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'stop' })
  await step($) // cancelled unsent: the turn was interrupted
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await ring($)

  await $.command.run({ command: 'timelord', args: 'play' })
  await until(() => engine.submitted.length > 0)
  settle(engine)
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick while Go on. is on its way: the Ring waits for it
  const sent = [...engine.submitted]
  await $.prompt.submit({ text: 'Go on.' }) // the engine's own hook run for Timelord's prompt
  await $.turn.start({ turnId: 'turn-2', text: 'Go on.' })
  await until(() => engine.appended.length > 0)
  for await (const _chunk of $.turn.step({ turnId: 'turn-2', index: 0, model: 'haiku', messageCount: 1 })) continue
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')

  expect(sent).toEqual(['Go on.'])
  expect(engine.appended).toHaveLength(1)
  expect(engine.appended[0]?.startsWith(RING_START)).toBe(true)
  expect(asked).toHaveLength(1)
})

function askingWorld(on: Parameters<TestBody>[1], answers: string[]) {
  const asked: string[] = []
  on('session.messages', () => ({ value: [{ role: 'assistant', text: 'Saved.', toolUses: [] }] }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const [question] = e.questions
    asked.push(question?.question ?? '')
    const answer = answers.shift() ?? 'Leave it'
    return { result: { questions: e.questions, answers: { [question?.question ?? '']: answer } } }
  })
  return asked
}

async function ringAndAnswer($: Parameters<TestBody>[0], engine: Engine) {
  await ring($)
  await lastCallEntered(engine)
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => ringOf(engine) !== 'asking' && ringOf(engine) !== 'pending')
}

test('after a Resume answer the bell is filled; a press cancels the continuation and a press after that asks again', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = askingWorld(on, ['Resume in a fresh session', 'Resume here'])
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ringAndAnswer($, engine)

  expect([ringOf(engine), lastCall(engine).choice]).toEqual(['continuing', 'fresh'])
  expect((await ui.find({ key: 'ring' }))?.props.dimColor).toBe(false)

  await ui.press({ key: 'ring' }) // cancel the future continuation
  expect([ringOf(engine), lastCall(engine).choice]).toEqual(['saved', 'leave'])
  expect((await ui.find({ key: 'ring' }))?.props.dimColor).toBe(true)

  await ui.press({ key: 'ring' }) // ask again
  await until(() => ringOf(engine) === 'continuing')

  expect(asked).toHaveLength(2)
  expect(lastCall(engine).choice).toBe('here')
  await ui.unmount()
})

test('after a negative answer the bell is transparent, and a press asks the question again', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = askingWorld(on, ['Leave it'])
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ringAndAnswer($, engine)

  expect([ringOf(engine), lastCall(engine).choice]).toEqual(['saved', 'leave'])
  expect((await ui.find({ key: 'ring' }))?.props.dimColor).toBe(true)
  await ui.press({ key: 'ring' })
  await until(() => asked.length === 2 && ringOf(engine) === 'saved')

  expect(asked).toHaveLength(2)
  await ui.unmount()
})

test('a new turn ends the Ring: the bell goes back to transparent', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  askingWorld(on, ['Resume here'])
  withUsage(on, windowAt('five_hour', 62, LATER))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ringAndAnswer($, engine)
  expect(ringOf(engine)).toBe('continuing')

  await $.turn.start({ turnId: 'turn-2', text: 'one more thing' })
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick writes the state

  expect(ringOf(engine)).toBe('idle')
})

test('the bell rings on its second press within five seconds; one press alone, or two far apart, ring nothing', async ($, on) => {
  const engine = fakeEngine(on)
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await ui.press({ key: 'ring' })
  expect(engine.appended).toEqual([])
  expect(JSON.parse(engine.files.get(STATE) ?? '{}').ringArmedUntilMs).toBe(engine.clock.nowMs + 5000)
  engine.clock.nowMs += 6000
  await ui.press({ key: 'ring' }) // the first press has expired: this one arms again
  expect(engine.appended).toEqual([])

  await ui.press({ key: 'ring' })

  expect(engine.appended).toHaveLength(1)
  expect(engine.appended[0]?.startsWith(RING_START)).toBe(true)
  expect(ringOf(engine)).toBe('pending')
  await ui.unmount()
})

test('the bell outside Play reserves the Ring on its second press, and a third cancels it', async ($, on) => {
  const engine = fakeEngine(on)
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ui.press({ key: 'hold' })

  await ui.press({ key: 'ring' })
  await ui.press({ key: 'ring' })
  expect(ringOf(engine)).toBe('reserved')
  await ui.press({ key: 'ring' })

  expect(ringOf(engine)).toBe('idle')
  expect(engine.appended).toEqual([])
  await ui.unmount()
})

test('a Ring is refused while an automatic Last call waits for its question', async ($, on) => {
  const engine = fakeEngine(on)
  withUsage(on, windowAt('five_hour', 99))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.session.measure(fiveHourAt(99))
  await lastCallEntered(engine)

  expect(await ring($)).toBe('A Last call is already under way.')
  expect(engine.appended).toHaveLength(1)
})

test('the automatic Last call waits while a Ring is under way and fires once it has ended', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  lastCallWorld(on, 'Leave it', 'Saved.')
  withUsage(on, windowAt('five_hour', 98.5))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await lastCallEntered(engine)

  await $.session.measure(fiveHourAt(99.2)) // the Ring's turn is still working
  const whileRinging = [...engine.appended]
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'saved', durationMs: 5, isAborted: false })
  await until(() => lastCall(engine).choice !== 'ask')
  await $.turn.start({ turnId: 'turn-2', text: 'go on' })
  await $.session.measure(fiveHourAt(99.4))
  await until(() => engine.appended.length === 2)

  expect(whileRinging).toHaveLength(1)
  expect(engine.appended).toHaveLength(2)
  expect(engine.appended[1]?.startsWith(LAST_CALL_START)).toBe(true)
})

test('a Ring the engine refuses is reported, writes no marker and leaves the next Ring free', async ($, on) => {
  const engine = fakeEngine(on)
  engine.refusal.reason = 'a policy forbids it'
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  expect(await ring($)).toContain('Claude will save its work at its next step') // the engine's answer comes when the note should enter
  await until(() => engine.toasts.some(toast => toast.startsWith('The Last call note was not delivered (a policy forbids it)')))

  expect(engine.files.has(LAST_CALL)).toBe(false)
  expect(ringOf(engine)).toBe('idle')
  engine.refusal.reason = undefined
  expect(await ring($)).toContain('Claude will save its work at its next step')
  await lastCallEntered(engine)
})

test('an idle Ring whose prompt the engine refuses leaves nothing to ask, and the automatic call stays free', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  const asked = lastCallWorld(on, 'Leave it', 'ok')
  engine.failing.add('prompt')
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await ring($)
  await until(() => engine.toasts.some(toast => toast.startsWith('Your prompt was not sent')) && !engine.files.has(LAST_CALL))
  engine.failing.delete('prompt')
  await $.turn.start({ turnId: 'turn-1', text: 'next' })
  await step($)
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  await $.turn.start({ turnId: 'turn-2', text: 'go on' })
  await $.session.measure(fiveHourAt(99))
  await lastCallEntered(engine)

  expect(asked).toEqual([])
  expect(engine.appended).toHaveLength(1)
  expect(engine.appended[0]?.startsWith(LAST_CALL_START)).toBe(true)
})

test('a Ring stopped before its note entered the turn ends, and the note entering later writes no marker', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  withUsage(on, windowAt('five_hour', 62, LATER))
  engine.stall.on = true
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ring($)
  await until(() => engine.stall.release !== undefined) // the note is handed over and waits for the engine
  expect(ringOf(engine)).toBe('pending')

  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await new Promise(resolve => setTimeout(resolve, 1200)) // a tick writes the state
  expect(ringOf(engine)).toBe('idle')
  engine.stall.release?.()
  await settleNotes()

  expect(engine.files.has(LAST_CALL)).toBe(false)
})

test('a Ring is refused while an automatic Last call note has not yet entered the turn', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  withUsage(on, windowAt('five_hour', 99.2))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($) // Last call from the step hook: its note waits for the tick

  expect(await ring($)).toBe('A Last call is already under way.')
  await lastCallEntered(engine)

  expect(engine.appended).toHaveLength(1)
})

test('a queued note that waited for the tick goes back to the queue when Play was left meanwhile', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const run = (args: string) => $.command.run({ command: 'timelord', args })
  await run('hold')
  await run('steer use staging')

  await run('play') // a command cannot submit: the queued note waits for the tick
  await run('hold') // and Play is left before it goes out
  await until(() => engine.files.get(`${DIR}/notes/sess-1234.txt`) === 'use staging\n')

  expect(engine.appended).toEqual([])
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n')
})

test('a Ring gives running subagents their own note', async ($, on) => {
  fakeEngine(on)
  const sent: string[] = []
  on('agent.list', () => ({ value: [{ id: 'sub-1', description: 'task', type: 'general-purpose', status: 'running', kind: 'local_agent' }] }))
  on('session.send', (_, e) => {
    sent.push(e.text)
    return { isDelivered: true }
  })
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await ring($)

  expect(sent).toEqual(['The user asked to wrap up. Stop now: return what you have, marked incomplete, and what is left. Start nothing new.'])
})

test('`timelordctl ring` rings from outside the session and toasts the outcome', async ($, on) => {
  const engine = fakeEngine(on)
  const control = `${DIR}/control/sess-1234.json`
  withUsage(on, windowAt('five_hour', 62))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  engine.files.set(control, JSON.stringify({ flag: 'ring', seq: '1', by: 'cli' }))
  await until(() => engine.appended.length > 0)

  expect(engine.appended[0]?.startsWith(RING_START)).toBe(true)
  expect(engine.toasts.some(toast => toast.startsWith('Ring: Claude will save its work at its next step. Your 5-hour limit is at 62%'))).toBe(true)
  expect(JSON.parse(engine.files.get(STATE) ?? '{}').flag).toBe('play')
})

test('a slider arrow is drawn active for about a second after a press, then dim again', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  const litArrow = () => JSON.parse(engine.files.get(STATE) ?? '{}').litArrow

  await ui.press({ key: 'harder' })
  const [softer, harder] = [await ui.find({ key: 'softer' }), await ui.find({ key: 'harder' })]
  engine.clock.nowMs += 1000
  await until(() => litArrow() === null)

  expect([softer?.props.dimColor, harder?.props.dimColor]).toEqual([true, false])
  expect(litArrow()).toBeNull()
  expect((await ui.find({ key: 'harder' }))?.props.dimColor).toBe(true)
  await ui.unmount()
})

test('the arrow at the end of the slider lights up though nothing moves', async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'softer' })

  expect((await ui.find({ key: 'softer' }))?.props.dimColor).toBe(false)
  expect((await ui.find({ key: 'play' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

test('the helper runs with python when python3 is missing or is only a stand-in, as on Windows', async ($, on) => {
  const engine = fakeEngine(on)
  engine.missing.add('python3')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await new Promise(resolve => setTimeout(resolve, 20)) // session.start resolves before Timelord's set-up ends

  expect(helperCalls(engine, 'register')[0]?.[0]).toBe('python')
  expect(JSON.parse(engine.files.get(STATE) ?? '{}').problem).toBeNull()
})

test('with no Python at all the band says what is missing', async ($, on) => {
  const engine = fakeEngine(on)
  for (const name of ['python3', 'python', 'py']) engine.missing.add(name)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await new Promise(resolve => setTimeout(resolve, 20)) // session.start resolves before Timelord's set-up ends

  expect(JSON.parse(engine.files.get(STATE) ?? '{}').problem).toBe('Timelord needs Python 3.9 or later on the PATH, as python3, python or py.')
})

test('with no Python installed the session still starts and the band says what is missing', async ($, on) => {
  const engine = fakeEngine(on)
  for (const name of ['python3', 'python', 'py']) engine.absent.add(name)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await new Promise(resolve => setTimeout(resolve, 20))

  expect(JSON.parse(engine.files.get(STATE) ?? '{}').problem).toBe('Timelord needs Python 3.9 or later on the PATH, as python3, python or py.')
})

test('a hold whose helper cannot run lets the step go on instead of retrying at once for ever', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  for (const name of ['python3', 'python', 'py']) engine.absent.add(name)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await new Promise(resolve => setTimeout(resolve, 20))
  engine.files.set(HELD, String(Date.now())) // as Hold leaves it

  await step($)

  expect(helperCalls(engine, 'wait-held')).toHaveLength(1)
})

test('a wait that fails only after a while keeps the hold, as a timed-out run did before', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  engine.slowWaitFailures.count = 3
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await new Promise(resolve => setTimeout(resolve, 20))
  engine.files.set(HELD, String(Date.now()))

  await step($)

  expect(helperCalls(engine, 'wait-held')).toHaveLength(3)
})

test('the state lives under USERPROFILE where it is set, as Windows Python reads it', async ($, on) => {
  const engine = fakeEngine(on)
  engine.env.set('USERPROFILE', '/profile/t') // a Windows path would be relative on Linux
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await new Promise(resolve => setTimeout(resolve, 20)) // session.start resolves before Timelord's set-up ends

  expect(engine.files.has('/profile/t/.claude/timelord/sessions/sess-1234.json')).toBe(true)
})

test('Pause freezes the tools and Play thaws them', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  // The stubbed clock resolves every tick at once, so the per-second sweep runs several times here.
  await ui.press({ key: 'pause' })
  expect(helperCalls(engine, 'pause-tools').length).toBeGreaterThanOrEqual(1)
  const thawsBefore = helperCalls(engine, 'resume-tools').length

  await ui.press({ key: 'play' })
  expect(helperCalls(engine, 'resume-tools').length).toBe(thawsBefore + 1)
  expect(engine.files.has(HELD)).toBe(false)
  await ui.unmount()
})

test('Freeze needs a second press before it freezes', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'freeze' })
  expect(helperCalls(engine, 'freeze')).toHaveLength(0)
  expect(await ui.find({ type: 'Text', text: /again to freeze/ })).toBeDefined()

  await ui.press({ key: 'freeze' })
  expect(helperCalls(engine, 'freeze')).toHaveLength(1)
  await ui.unmount()
})

test('a note typed in the band is queued for the resume', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'hold' })
  expect(await ui.find({ key: 'note' })).toBeDefined()
  await ui.input({ key: 'note', text: 'check the logs first' })

  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('check the logs first\n')
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📬')
  expect(await ui.find({ key: 'note' })).toBeDefined() // the field stays for the next note
  await ui.unmount()
})

test('a note typed while Claude is idle goes out as a new prompt and warns', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'hold' })
  await ui.input({ key: 'note', text: 'use the staging bucket' })

  expect(engine.submitted).toEqual(['use the staging bucket'])
  expect(engine.toasts[0]).toContain('new prompt')
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
  expect(await ui.find({ key: 'note' })).toBeDefined()
  await ui.unmount()
})

test('a note sent as a new prompt stays in the band until the next turn ends', async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  const sent = () => ui.find({ type: 'Text', text: /Sent as a new prompt/ })
  expect(await sent()).toBeUndefined()

  await ui.press({ key: 'hold' })
  await ui.input({ key: 'note', text: 'use the staging bucket' })
  expect((await sent())?.text).toBe('Sent as a new prompt: use the staging bucket')

  await $.turn.start({ turnId: 'turn-2', text: 'use the staging bucket' })
  expect(await sent()).toBeDefined()
  await $.turn.complete({ turnId: 'turn-2', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  expect(await sent()).toBeUndefined()
  await ui.unmount()
})

test('going back to Play after a Stop shows the notes that went out with Go on.', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  await ui.input({ key: 'note', text: 'check the logs' })
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  await ui.press({ key: 'play' })

  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\ncheck the logs\n\nGo on.'])
  expect((await ui.find({ type: 'Text', text: /Sent as a new prompt/ }))?.text).toBe('Sent as a new prompt: check the logs')
  await ui.unmount()
})

test('queued notes can be listed and discarded one by one', async ($, on) => {
  const engine = fakeEngine(on)
  const notesFile = `${DIR}/notes/sess-1234.txt`
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  for (const text of ['one', 'two']) {
    await ui.input({ key: 'note', text })
  }
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📬')

  await ui.press({ key: 'pending' })
  expect((await ui.find({ type: 'Text', text: /^two$/ }))?.text).toBe('two')
  await ui.press({ key: 'discard-0' })
  expect(engine.files.get(notesFile)).toBe('two\n')
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📬')

  await ui.press({ key: 'discard-0' })
  expect(engine.files.has(notesFile)).toBe(false)
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📫')
  expect(await ui.find({ key: 'discard-0' })).toBeUndefined()
  await ui.unmount()
})

test('the note field grows a row for each line of text it wraps', async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  expect((await ui.find({ key: 'note' }))?.props.rows).toBe(1)

  await ui.input({ key: 'note', text: 'x'.repeat(200), kind: 'change' })

  expect((await ui.find({ key: 'note' }))?.props.rows).toBe(3)
  await ui.unmount()
})

test('a long draft is previewed, wrapped and dim, where the field is one line', async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'vscode', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount({ ...BAND, surface: 'vscode' })
  await ui.press({ key: 'hold' })

  await ui.input({ key: 'note', text: 'short', kind: 'change' })
  expect(await ui.find({ type: 'Text', text: /^short$/ })).toBeUndefined()

  const long = 'check the staging bucket first, then the logs of the last run, and tell me what failed and why '.repeat(2)
  await ui.input({ key: 'note', text: long, kind: 'change' })
  const preview = await ui.find({ type: 'Text', text: /check the staging bucket/ })
  expect([preview?.text, preview?.props.dimColor]).toEqual([long, true])
  await ui.unmount()
})

test('notes go in front of a message that was waiting behind a cancelled step', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  await ui.input({ key: 'note', text: 'use staging' })

  const held = (async () => {
    for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 0, model: 'haiku', messageCount: 1 })) continue
  })()
  await ui.press({ key: 'play' })
  await held
  expect(engine.aborted).toEqual(['turn-1'])
  expect(engine.submitted).toEqual([])

  await $.prompt.submit({ text: 'and run the tests' })
  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\nuse staging\n\nand run the tests'])
  await ui.unmount()
})

test('the note field is hidden at first, and the steer button shows and hides it and stores the choice', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.delete('showNote')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'note' })).toBeUndefined()

  await ui.press({ key: 'addnote' })
  expect(await ui.find({ key: 'note' })).toBeDefined()
  expect(engine.store.get('showNote')).toBe(true)
  await ui.press({ key: 'addnote' })
  expect(await ui.find({ key: 'note' })).toBeUndefined()
  expect(engine.store.get('showNote')).toBe(false)
  await ui.unmount()
})

test('a note field opened in an earlier session stays open when a session starts', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('showNote', true)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ key: 'note' })).toBeDefined()
  await ui.unmount()
})

test('going back to Play keeps the note field and the steer button', async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  expect(await ui.find({ key: 'note' })).toBeDefined()

  await ui.press({ key: 'play' })

  expect(await ui.find({ key: 'note' })).toBeDefined()
  expect(await ui.find({ key: 'addnote' })).toBeDefined()
  await ui.unmount()
})

test('a note typed in Play while Claude works joins the main conversation at once', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)

  expect((await ui.find({ key: 'note' }))?.props.placeholder).toContain('sent now, delivered at the next step')
  await ui.input({ key: 'note', text: 'check the logs\n  first' })

  expect(engine.appended).toEqual(['Note from the user, sent while you were working:\ncheck the logs first'])
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
  expect(engine.toasts[0]).toContain('Note handed to Claude Code')
  expect(await ui.find({ key: 'note' })).toBeDefined()
  await ui.unmount()
})

test('a note the engine refuses is reported with its text', async ($, on) => {
  const engine = fakeEngine(on)
  engine.refusal.reason = 'a policy forbids it'
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)

  await ui.input({ key: 'note', text: 'use staging' })
  await until(() => engine.toasts.length > 1) // the engine answers when the note should enter the turn

  expect(engine.appended).toEqual([])
  expect(engine.toasts).toEqual(['Note handed to Claude Code. Claude reads it at its next step.', 'Your note was not delivered (a policy forbids it): Note from the user, sent while you were working:\nuse staging'])
  expect(engine.logs).toEqual(['📨 Steer note sent to the conversation: use staging', '📨 Steer note not delivered (a policy forbids it): use staging'])
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n') // kept, not lost with the cleared draft
  await ui.unmount()
})

async function holdWithNote($: Parameters<TestBody>[0], engine: Engine) {
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  await ui.input({ key: 'note', text: 'use staging' })
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n')
  return ui
}

test('a held note reaches the main agent as the user\'s message after its tool result', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)

  const call = $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-1' })
  await ui.press({ key: 'play' })
  const ran = await call
  await entered(engine) // a tool hook cannot submit, so it goes at the next tick

  expect(ran.context).toBeUndefined()
  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.logs).toContain('📨 Steer note sent to the conversation: use staging')
  await ui.unmount()
})

test('a subagent that resumes hands the held note to the main conversation and does not read it', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)

  const call = $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-1', agentId: 'fork-1' })
  await ui.press({ key: 'play' })
  const ran = await call

  expect(ran.context).toBeUndefined()
  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
  await ui.unmount()
})

test('a note the engine refuses a subagent to hand over stays queued', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)
  engine.refusal.reason = 'a policy forbids it'

  const call = $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-1', agentId: 'fork-1' })
  await ui.press({ key: 'play' })
  const ran = await call

  expect(ran.context).toBeUndefined()
  expect(engine.appended).toEqual([])
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n')
  expect(engine.toasts[0]).toContain('a policy forbids it')
  expect(engine.logs.at(-1)).toBe('📨 Steer note not delivered (a policy forbids it), kept in the queue: use staging')
  await ui.unmount()
})

test('a note queued in Hold goes to the main conversation when Play leaves no hold to claim it', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)

  await ui.press({ key: 'play' })

  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📫')
  await ui.unmount()
})

test('a note added while a tool waits to start in Pause reaches Claude as the user\'s message after Play', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'pause' })
  const call = $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-1' })
  // The kit ends a held tool call when the band's field is typed into; the engine does not (2.1.332, tmux run).
  await $.command.run({ command: 'timelord', args: 'steer use staging' })

  await ui.press({ key: 'play' })
  const ran = await call
  await entered(engine)

  expect(ran.context).toBeUndefined()
  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
  await ui.unmount()
})

test('a note queued in Play by timelordctl goes to the main conversation once Play has settled', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  engine.files.set(`${DIR}/notes/sess-1234.txt`, 'use staging\n')
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(engine.appended).toEqual([]) // a step that Play just resumed claims its notes first

  engine.clock.nowMs += 2000
  await until(() => engine.appended.length > 0)

  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
})

test('a queued note the engine refuses in Play is not offered again every second', async ($, on) => {
  const engine = fakeEngine(on)
  engine.refusal.reason = 'a policy forbids it'
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  engine.files.set(`${DIR}/notes/sess-1234.txt`, 'use staging\n')

  engine.clock.nowMs += 2000
  await until(() => engine.toasts.length > 0)
  for (const _ of [1, 2]) {
    engine.clock.nowMs += 2000
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  expect(engine.toasts).toHaveLength(1)
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n')
})

test('notes reach the helper after --, so a note that starts with a dash stays a note', async ($, on) => {
  const engine = fakeEngine(on)
  await holdWithNote($, engine)
  expect(engine.runs.find(argv => argv[2] === 'append')?.slice(3)).toEqual([`${DIR}/notes/sess-1234.txt`, '--', 'use staging'])
})

test('a queue refused while Claude worked goes out as a prompt once the turn has ended', async ($, on) => {
  const engine = fakeEngine(on)
  engine.refusal.reason = 'a policy forbids it'
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  engine.files.set(`${DIR}/notes/sess-1234.txt`, 'use staging\n')
  engine.clock.nowMs += 2000
  await until(() => engine.toasts.length > 0)

  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  engine.clock.nowMs += 2000
  await until(() => engine.submitted.length > 0)

  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
})

test('Play pressed while a stopped turn is still closing sends Go on. once it has closed', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })

  await ui.press({ key: 'play' })
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  expect(engine.submitted).toEqual(['Go on.'])
  await ui.unmount()
})

test('notes still queued when Play is pressed with Claude idle go out as a new prompt', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)
  await $.session.stop({ isTurnRunning: true })
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  await ui.press({ key: 'play' })

  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📫')
  await ui.unmount()
})

test('a note added in Stop with Claude idle waits and goes out with Go on. at Play', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  await ui.input({ key: 'note', text: 'use staging' })
  expect(engine.submitted).toEqual([])
  expect((await ui.find({ key: 'pending' }))?.text).toBe('📬')

  await ui.press({ key: 'play' })
  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\nuse staging\n\nGo on.'])
  await ui.unmount()
})

test('a note typed in Play while Claude is idle goes out as a new prompt that starts at once', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.input({ key: 'note', text: 'use the staging bucket' })

  expect(engine.submitted).toEqual(['use the staging bucket'])
  expect(engine.toasts).toEqual(['Claude is idle, so your note was sent as a new prompt.'])
  expect(engine.appended).toEqual([])
  await ui.unmount()
})

test('a subagent step that resumes hands the held note to the main conversation without cancelling', async ($, on) => {
  const engine = fakeEngine(on)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  const ui = await holdWithNote($, engine)

  const held = (async () => {
    for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 0, model: 'haiku', messageCount: 1, agentId: 'fork-1' })) continue
  })()
  await ui.press({ key: 'play' })
  await held

  expect(engine.aborted).toEqual([])
  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  await ui.unmount()
})

test('the info toggle is stored and starts hidden', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /Running normally/ })).toBeUndefined()

  await ui.press({ key: 'info' })

  expect(engine.store.get('showInfo')).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Running normally/ })).toBeDefined()
  await ui.unmount()
})

test('the key row toggle is stored and starts hidden', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /Ctrl/ })).toBeUndefined()

  await ui.press({ key: 'keys' })

  expect(engine.store.get('showKeys')).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Ctrl/ })).toBeDefined()
  await ui.unmount()
})

test('/timelord sets a state typed in any casing', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  const held = await $.command.run({ command: 'timelord', args: 'HoLd' })
  expect(held.text).toBe('Timelord is now on ⏳ Hold.')
  expect(engine.files.has(HELD)).toBe(true)

  expect((await $.command.run({ command: 'timelord', args: 'hold' })).text).toBe('Timelord is already on ⏳ Hold.')
  expect((await $.command.run({ command: 'timelord', args: 'PLAY' })).text).toBe('Timelord is now on ▶️ Play.')
  expect(engine.files.has(HELD)).toBe(false)
  expect((await $.command.run({ command: 'timelord', args: 'nope' })).text).toContain('Unknown state "nope"')
  expect((await $.command.run({ command: 'timelord', args: '' })).text).toContain('Timelord is on ▶️ Play.')
})

test('the freeze_max_seconds option caps how long a Freeze lasts', { options: { freeze_max_seconds: 30 } }, async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  const armed = await $.command.run({ command: 'timelord', args: 'freeze' })

  expect(armed.text).toContain('freeze this whole session for up to 0:30')
})

test('a freeze_max_seconds of 0 or less is ignored', { options: { freeze_max_seconds: -5 } }, async ($, on) => {
  fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  const armed = await $.command.run({ command: 'timelord', args: 'freeze' })

  expect(armed.text).toContain('freeze this whole session for up to 59:50')
})

test('/timelord freeze says so when the freeze helper fails', async ($, on) => {
  const engine = fakeEngine(on)
  engine.failing.add('freeze')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await $.command.run({ command: 'timelord', args: 'freeze' })
  const second = await $.command.run({ command: 'timelord', args: 'freeze' })

  expect(second.text).toBe('Freeze did not start. Timelord is on ⏳ Hold.')
})

test('/timelord steer sends a note in any casing, and says where it went', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const steer = async (args: string) => (await $.command.run({ command: 'timelord', args })).text

  expect(await steer('STEER check the Logs')).toBe('Steer note sent as a new prompt: check the Logs')
  await new Promise(resolve => setTimeout(resolve, 5)) // the engine refuses a submit inside a command.run hook, so it goes out on the next tick
  expect(engine.submitted).toEqual(['check the Logs'])
  expect(engine.toasts).toEqual(['Claude is idle, so your note was sent as a new prompt.'])

  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  expect(await steer('steer one more thing')).toBe('Steer note handed to Claude Code; Claude reads it at its next step: one more thing')
  await entered(engine)
  expect(engine.appended).toEqual(['Note from the user, sent while you were working:\none more thing'])

  await steer('hold')
  expect(await steer('StEeR use  staging')).toBe('Steer note queued; Claude reads it when you resume: use staging')
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n')
})

test('/timelord steer without a note says how to write one, and a note the engine refuses is reported when it answers', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  expect((await $.command.run({ command: 'timelord', args: 'steer' })).text).toBe('Write the note after the command: /timelord steer <note>.')
  engine.refusal.reason = 'a policy forbids it'
  expect((await $.command.run({ command: 'timelord', args: 'steer use staging' })).text).toBe('Steer note handed to Claude Code; Claude reads it at its next step: use staging')
  await until(() => engine.toasts.some(toast => toast.startsWith('Your note was not delivered (a policy forbids it)'))) // reported once the engine answers
  expect((await $.command.run({ command: 'timelord', args: 'hold now' })).text).toContain('Unknown state "hold now"')
})

test('every note Timelord sends is also logged in the chat', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.input({ key: 'note', text: 'idle note' })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await ui.input({ key: 'note', text: 'live note' })

  expect(engine.logs).toEqual(['📨 Steer note sent as a new prompt: idle note', '📨 Steer note sent to the conversation: live note'])
  await ui.unmount()
})

test('in the VS Code panel a note row is also stored as a transcript notice', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.command.run({ command: 'timelord', args: 'steer use staging' })

  expect(engine.logs).toEqual(['📨 Steer note sent to the conversation: use staging'])
  expect(engine.notices).toEqual(['📨 Steer note sent to the conversation: use staging'])
})

test('in the terminal a note row is not stored twice, since the terminal keeps its log rows', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.command.run({ command: 'timelord', args: 'steer use staging' })

  expect(engine.logs).toEqual(['📨 Steer note sent to the conversation: use staging'])
  expect(engine.notices).toEqual([])
})

test('a queued note is stored as a transcript notice and adds no chat row', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'hold' })

  await $.command.run({ command: 'timelord', args: 'steer use staging' })

  expect(engine.notices).toEqual(['📨 Steer note queued; Claude reads it when you resume: use staging'])
  expect(engine.logs).toEqual([])
})

test('a note an earlier process appended but no request carried is reported at the next start', async ($, on) => {
  const engine = fakeEngine(on)
  engine.files.set(INFLIGHT, JSON.stringify({ pid: 5151, pidStart: '123', notes: ['use staging'] }))

  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await new Promise(resolve => setTimeout(resolve, 5)) // set-up still runs after session.start resolves; ending first leaks

  expect(engine.toasts).toEqual(["Your note may not have reached Claude: the session closed before Claude's next step. use staging"])
  expect(engine.logs).toEqual(['📨 Steer note may not have reached Claude (the session closed before its next step): use staging'])
  expect(engine.files.has(INFLIGHT)).toBe(false)
})

test('a mod reload in the same process keeps waiting on its notes without reporting them', async ($, on) => {
  const engine = fakeEngine(on)
  engine.files.set(INFLIGHT, JSON.stringify({ pid: 4242, pidStart: '123', notes: ['use staging'] }))

  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  expect(engine.toasts).toEqual([])
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })

  expect(engine.files.has(INFLIGHT)).toBe(false)
})

test('a note stops waiting once its prompt has entered the turn', async ($, on) => {
  const engine = fakeEngine(on)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer use staging' })
  expect(JSON.parse(engine.files.get(INFLIGHT) ?? '{}')).toEqual({ pid: 4242, pidStart: '123', notes: ['use staging'] })

  await entered(engine) // the prompt enters the turn at the next tick
  await until(() => !engine.files.has(INFLIGHT))

  expect(engine.files.has(INFLIGHT)).toBe(false)
})

test('notes handed over but not yet in the turn stay recorded when a step clears the waiting ones', async ($, on) => {
  const engine = fakeEngine(on)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer first' })

  const step = (async () => {
    for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 1, model: 'haiku', messageCount: 2 })) continue
  })()
  await $.command.run({ command: 'timelord', args: 'steer second' })
  await step

  expect(JSON.parse(engine.files.get(INFLIGHT) ?? '{}').notes).toEqual(['first', 'second']) // neither has entered the turn yet
})

test('a note still counts as sent when its waiting record cannot be written', async ($, on) => {
  const engine = fakeEngine(on)
  engine.failing.add(INFLIGHT)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  const sent = await $.command.run({ command: 'timelord', args: 'steer use staging' })

  expect(sent.text).toBe('Steer note handed to Claude Code; Claude reads it at its next step: use staging')
})

test('a turn that ends with an interruption stops the wait, one ended by an error does not', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer use staging' })

  await $.turn.complete({ turnId: 'turn-1', reason: 'error', answer: '', durationMs: 5, isAborted: false })
  expect(engine.files.has(INFLIGHT)).toBe(true)
  await $.turn.start({ turnId: 'turn-2', text: 'go on' })
  await $.turn.complete({ turnId: 'turn-2', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  expect(engine.files.has(INFLIGHT)).toBe(false)
})

// A model request that reports its usage; a subagent's context is much larger than main's here.
function fakeSteps(on: Parameters<TestBody>[1]) {
  on('turn.step', async function* (_, e) {
    const usage = { input_tokens: e.agentId === undefined ? 45_000 : 99_000 }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage }
  })
}

async function step($: Parameters<TestBody>[0], agentId?: string) {
  for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 0, model: 'haiku', messageCount: 1, agentId })) continue
}

test('the free window ends with the first cache to run out, and only main sets the token estimate', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($)
  const mainEndedBy = Date.now()
  await new Promise(resolve => setTimeout(resolve, 5))
  await step($, 'sub-1')

  await $.command.run({ command: 'timelord', args: 'hold' })

  const state = JSON.parse(engine.files.get(STATE) ?? '{}')
  expect(state.windowEndsAtMs).toBeLessThanOrEqual(mainEndedBy + HOUR_MS)
  expect(state.costText).toContain('≈45k tokens')
})

test('a subagent that has finished no longer shortens the free window', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($, 'sub-1')
  const subEndedBy = Date.now()
  await new Promise(resolve => setTimeout(resolve, 5))
  await step($)

  await $.turn.complete({ turnId: 'sub-turn', agentId: 'sub-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })
  await $.command.run({ command: 'timelord', args: 'hold' })

  expect(JSON.parse(engine.files.get(STATE) ?? '{}').windowEndsAtMs).toBeGreaterThan(subEndedBy + HOUR_MS)
})

test('Stop says the context is written to the cache again once the cache window has passed', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($)
  engine.clock.nowMs = Date.now()
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  expect(JSON.parse(engine.files.get(STATE) ?? '{}').costText).toContain('read from the cache')

  engine.clock.nowMs += HOUR_MS + 1000
  await ui.press({ key: 'info' })

  expect(JSON.parse(engine.files.get(STATE) ?? '{}').costText).toContain('written to the cache again')
  await ui.unmount()
})

test('a subagent request that ends while the main one still streams keeps Freeze short of the stream stall limit', async ($, on) => {
  const engine = fakeEngine(on)
  let release = () => {}
  const mainOpen = new Promise<void>(resolve => (release = resolve))
  on('turn.step', async function* (_, e) {
    if (e.agentId === undefined) await mainOpen
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 1 } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const main = step($)
  await new Promise(resolve => setTimeout(resolve, 5))
  await step($, 'agent-1')
  engine.clock.nowMs = Date.now()

  const armed = await $.command.run({ command: 'timelord', args: 'freeze' })
  release()
  await main

  expect(armed.text).toContain('freeze this whole session for up to 2:20')
})

test('Freeze holds instead when too little free window is left to freeze safely', async ($, on) => {
  const engine = fakeEngine(on)
  fakeSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await step($)
  engine.clock.nowMs = Date.now() + HOUR_MS - 20_000

  const first = await $.command.run({ command: 'timelord', args: 'freeze' })
  const second = await $.command.run({ command: 'timelord', args: 'freeze' })

  expect(first.text).toBe('Run /timelord freeze again within 5 s to hold: too little free window is left to freeze safely.')
  expect(second.text).toBe('Freeze did not start. Timelord is on ⏳ Hold.')
  expect(helperCalls(engine, 'freeze')).toHaveLength(0)
  expect(engine.toasts.at(-1)).toBe('Freeze did not start: too little free window is left to freeze safely. Timelord holds instead.')
})

test('a tool held before it starts in Pause is not run once the hold reaches the tool hook limit', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'pause' })

  const call = $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  engine.clock.nowMs += 18 * 60_000
  const ran = await call

  expect(ran.deny).toBe('Not run: the session was paused before this tool started. Run it again if it is still needed.')
  expect(engine.logs.at(-1)).toBe("⏸️ Pause outlasted the tool hook's limit: Bash was not run")
  expect(engine.files.has(HELD)).toBe(true)
})

test('a prompt Timelord could not send is reported with its text', async ($, on) => {
  const engine = fakeEngine(on)
  engine.failing.add('prompt')
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  await ui.input({ key: 'note', text: 'use staging' })

  await new Promise(resolve => setTimeout(resolve, 5))
  expect(engine.toasts.at(-1)).toContain('Your prompt was not sent (')
  expect(engine.toasts.at(-1)).toContain('): use staging')
  expect(engine.logs.at(-1)).toContain('Prompt not sent (')
  expect(await ui.find({ type: 'Text', text: /Sent as a new prompt/ })).toBeUndefined()
  await ui.unmount()
})

test('a note with line breaks is one queued line', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })

  await ui.input({ key: 'note', text: 'check the logs\n  then the bucket' })

  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('check the logs then the bucket\n')
  await ui.unmount()
})

test('discarding a note keeps one that arrived meanwhile', async ($, on) => {
  const engine = fakeEngine(on)
  const notesFile = `${DIR}/notes/sess-1234.txt`
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })
  for (const text of ['one', 'two', 'three']) {
    await ui.input({ key: 'note', text })
  }
  await ui.press({ key: 'pending' })

  await ui.press({ key: 'discard-1' })

  expect(engine.files.get(notesFile)).toBe('one\nthree\n')
  expect(engine.runs.some(argv => argv[2] === 'mv' && argv[4]?.endsWith('.discard'))).toBe(true)
  await ui.unmount()
})

test('/timelord freeze takes a second run, like its button', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  expect((await $.command.run({ command: 'timelord', args: 'Freeze' })).text).toContain('again within 5 s')
  expect(helperCalls(engine, 'freeze')).toHaveLength(0)
  expect((await $.command.run({ command: 'timelord', args: 'freeze' })).text).toBe('Timelord is now on ❄️ Freeze.')
  expect(helperCalls(engine, 'freeze')).toHaveLength(1)
})

test('a stored info choice is applied when a session starts', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('showInfo', true)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /Running normally/ })).toBeDefined()
  await ui.unmount()
})

const STOPPED_TOOL = 'Not run: the user stopped the turn before this tool started. Run it again if it is still needed.'

// A main step whose request the engine would send: `sent` counts the requests that went out.
function countedSteps(on: Parameters<TestBody>[1]) {
  const sent = { count: 0 }
  on('turn.step', async function* (_, e) {
    sent.count += 1
    return { turnId: e.turnId, index: e.index, answer: 'partial', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return sent
}

test('the first Stop refuses tools not yet started and cancels the next request unsent, then Play sends Go on.', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'stop' })
  expect(engine.aborted).toEqual([])
  expect(await ui.find({ type: 'Text', text: /Stopping after the running step/ })).toBeDefined()
  expect((await $.tool.call({ tool: 'Bash', command: 'rm -rf build', tool_use_id: 'tool-1' })).deny).toBe(STOPPED_TOOL)
  const result = await (async () => {
    const steps = $.turn.step({ turnId: 'turn-1', index: 1, model: 'haiku', messageCount: 3 })
    for (;;) {
      const chunk = await steps.next()
      if (chunk.done) return chunk.value
    }
  })()

  expect(sent.count).toBe(0)
  expect(result.answer).toBe('')
  expect(engine.aborted).toEqual(['turn-1'])
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await ui.press({ key: 'play' })
  expect(engine.submitted).toEqual(['Go on.'])
  await ui.unmount()
})

test('a second Stop while the turn winds down cancels it at once', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })

  expect(engine.aborted).toEqual(['turn-1'])
  expect((await ui.find({ key: 'stop' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

test('the slider arrow on Stop does not stop the turn at once', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })

  await ui.press({ key: 'harder' })

  expect(engine.aborted).toEqual([])
  await ui.unmount()
})

test('while Stop waits, a running subagent goes on with its own tools and steps', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  on('agent.spawn', () => ({ model: 'm', agentId: 'sub-1' }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.agent.spawn({ prompt: 'p', description: 'fg work', tool_use_id: 'toolu_fg', background: false } as never)
  await $.command.run({ command: 'timelord', args: 'stop' })

  const ran = await $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-2', agentId: 'sub-1' })
  await step($, 'sub-1')

  expect(ran.deny).toBeUndefined()
  expect(sent.count).toBe(1)
  expect(engine.aborted).toEqual([])
})

test('a turn that answers on its own while Stop waits gets no Go on. at Play', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })

  await ui.press({ key: 'play' })

  expect(engine.submitted).toEqual([])
  await ui.unmount()
})

test('Stop releases a held step and cancels it unsent; its notes wait for Play', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  const ui = await holdWithNote($, engine)
  const held = step($)

  await ui.press({ key: 'stop' })
  await held

  expect(sent.count).toBe(0)
  expect(engine.aborted).toEqual(['turn-1'])
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await ui.press({ key: 'play' })
  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\nuse staging\n\nGo on.'])
  await ui.unmount()
})

test('a turn that starts in Stop, as a finished background task starts one, makes no request; Play sends Go on.', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })
  await $.turn.complete({ turnId: 'turn-1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false })

  await $.turn.start({ turnId: 'turn-2', text: 'Background command "tests" completed' })
  for await (const _chunk of $.turn.step({ turnId: 'turn-2', index: 0, model: 'haiku', messageCount: 3 })) continue
  expect(sent.count).toBe(0)
  expect(engine.aborted).toEqual(['turn-2'])
  await $.turn.complete({ turnId: 'turn-2', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  await ui.press({ key: 'play' })
  expect(engine.submitted).toEqual(['Go on.'])
  await ui.unmount()
})

const STOPPED = `${DIR}/stopped/sess-1234`
const isWaitingOnStop = (engine: Engine) => helperCalls(engine, 'wait-held').some(argv => argv.includes(STOPPED))

test('a background agent waits under Stop before its next request and goes on at Play', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  on('agent.spawn', () => ({ model: 'm', agentId: 'bg-1' }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.agent.spawn({ prompt: 'p', description: 'bg work', tool_use_id: 'toolu_ag', background: true } as never)
  await $.command.run({ command: 'timelord', args: 'stop' })

  const held = step($, 'bg-1')
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
  expect(engine.files.has(STOPPED)).toBe(false)
})

test('with Claude idle under Stop, any agent step waits for Play, also one spawned before a reload', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'timelord', args: 'stop' })

  const held = step($, 'sub-old')
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
})

test('under Stop a background agent\'s own subagent waits too, though the turn still runs', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  on('agent.spawn', (_, e) => ({ model: 'm', agentId: e.description === 'bg work' ? 'bg-1' : 'bg-child' }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.agent.spawn({ prompt: 'p', description: 'bg work', tool_use_id: 'toolu_bg', background: true } as never)
  await $.agent.spawn({ prompt: 'p', description: 'child', tool_use_id: 'toolu_c', background: false, parentAgentId: 'bg-1' } as never)
  await $.command.run({ command: 'timelord', args: 'stop' })

  const held = step($, 'bg-child')
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
})

test('under Stop an agent started before a reload waits, though the turn still runs', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'stop' })

  const held = step($, 'sub-old')
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
})

test('under Stop a foreground subagent that steps before its spawn returns is not held', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  const spawn = { isStarted: false, finish: () => {} }
  on('agent.spawn', () => new Promise(resolve => {
    spawn.isStarted = true
    spawn.finish = () => resolve({ model: 'm', agentId: 'fg-1' })
  }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'stop' })
  const spawned = $.agent.spawn({ prompt: 'p', description: 'fg work', tool_use_id: 'toolu_fg', background: false } as never)
  await until(() => spawn.isStarted)

  await step($, 'fg-1')
  spawn.finish()
  await spawned

  expect(sent.count).toBe(1)
  expect(isWaitingOnStop(engine)).toBe(false)
})

test('an agent step that comes while Stop is being set waits for it, though the stop file is slow to write', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  engine.slowWrites.add(STOPPED)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  const stopping = $.command.run({ command: 'timelord', args: 'stop' })
  const stepped = step($, 'sub-old')
  await stopping
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await stepped

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
})

test('two state changes at once end with the files of the later one', async ($, on) => {
  const engine = fakeEngine(on)
  engine.slowWrites.add(STOPPED)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })

  await Promise.all([$.command.run({ command: 'timelord', args: 'stop' }), $.command.run({ command: 'timelord', args: 'hold' })])

  expect(engine.files.has(HELD)).toBe(true)
  expect(engine.files.has(STOPPED)).toBe(false)
})

test('a stop file that cannot be written still stops the turn, and says background agents keep running', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  engine.failing.add(STOPPED)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  await $.command.run({ command: 'timelord', args: 'stop' })
  await step($, 'sub-old')
  await step($)

  expect(engine.toasts.some(toast => toast.startsWith('Stop could not write its file'))).toBe(true)
  expect(sent.count).toBe(1) // the agent goes on; main's request is cancelled
  expect(engine.aborted).toEqual(['turn-1'])
})

test('an agent held by Hold stays held when Hold turns into Stop', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  engine.slowWrites.add(STOPPED) // the hold file goes before the stop file is there: the agent must not slip through
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'timelord', args: 'hold' })
  const held = step($, 'sub-old')
  await until(() => helperCalls(engine, 'wait-held').some(argv => argv.includes(HELD)))

  await $.command.run({ command: 'timelord', args: 'stop' })
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
})

test('under Stop the subagent of a background agent not seen spawning waits, though the turn still runs', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  on('agent.spawn', () => ({ model: 'm', agentId: 'child' }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.agent.spawn({ prompt: 'p', description: 'child', tool_use_id: 'toolu_c', background: false, parentAgentId: 'bg-unseen' } as never)
  await $.command.run({ command: 'timelord', args: 'stop' })

  const held = step($, 'child')
  await until(() => isWaitingOnStop(engine))
  const whileStopped = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileStopped).toBe(0)
  expect(sent.count).toBe(1)
})

test('under Stop a foreground subagent of a foreground subagent finishes too', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  on('agent.spawn', (_, e) => ({ model: 'm', agentId: e.description === 'outer' ? 'fg-a' : 'fg-b' }))
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.agent.spawn({ prompt: 'p', description: 'outer', tool_use_id: 'toolu_a', background: false } as never)
  await $.agent.spawn({ prompt: 'p', description: 'inner', tool_use_id: 'toolu_b', background: false, parentAgentId: 'fg-a' } as never)
  await $.command.run({ command: 'timelord', args: 'stop' })

  await step($, 'fg-b')

  expect(sent.count).toBe(1)
  expect(isWaitingOnStop(engine)).toBe(false)
})

test('a background agent waiting under Stop stays held when Stop turns into Hold', async ($, on) => {
  const engine = fakeEngine(on)
  const sent = countedSteps(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'timelord', args: 'stop' })
  const held = step($, 'sub-old')
  await until(() => isWaitingOnStop(engine))

  await $.command.run({ command: 'timelord', args: 'hold' })
  await until(() => helperCalls(engine, 'wait-held').some(argv => argv.includes(HELD)))
  const whileHeld = sent.count
  await $.command.run({ command: 'timelord', args: 'play' })
  await held

  expect(whileHeld).toBe(0)
  expect(sent.count).toBe(1)
})

test('Esc while Stop winds down counts as the stop, so Play sends Go on.', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'stop' })

  await $.session.stop({ isTurnRunning: true })
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })
  await ui.press({ key: 'play' })

  expect(engine.submitted).toEqual(['Go on.'])
  await ui.unmount()
})

test('/timelord stop ends the turn after its step, and a second run stops it now', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  const first = await $.command.run({ command: 'timelord', args: 'stop' })
  expect(engine.aborted).toEqual([])
  const second = await $.command.run({ command: 'timelord', args: 'STOP' })

  expect(first.text).toBe('Timelord is now on ⏹️ Stop: the turn ends after its running step. Run /timelord stop again to stop it now.')
  expect(second.text).toBe('Stopped the turn now: the reply being written is cut, running commands move to the background, and resuming costs one more request.')
  expect(engine.aborted).toEqual(['turn-1'])
})

test('a remote stop ends the turn after its step, and a second one stops it now', async ($, on) => {
  const engine = fakeEngine(on)
  const control = `${DIR}/control/sess-1234.json`
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  engine.files.set(control, JSON.stringify({ flag: 'stop', seq: '1', by: 'cli' }))
  await until(() => JSON.parse(engine.files.get(STATE) ?? '{}').flag === 'stop')
  expect(JSON.parse(engine.files.get(STATE) ?? '{}').flag).toBe('stop')
  expect(engine.aborted).toEqual([])

  engine.files.set(control, JSON.stringify({ flag: 'stop', seq: '2', by: 'cli' }))
  await until(() => engine.aborted.length > 0)
  expect(engine.aborted).toEqual(['turn-1'])
})

test('Esc keeps its default and leaves a Hold pause as it is', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'hold' })

  await $.session.stop({ isTurnRunning: true })

  expect(engine.aborted).toEqual([])
  expect((await ui.find({ key: 'hold' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

test('Esc during Pause thaws the tools and keeps the pause as Hold', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'pause' })
  const thawsBefore = helperCalls(engine, 'resume-tools').length

  await $.session.stop({ isTurnRunning: true })

  expect(helperCalls(engine, 'resume-tools').length).toBe(thawsBefore + 1)
  expect((await ui.find({ key: 'hold' }))?.props.dimColor).toBe(false)
  expect(engine.files.has(HELD)).toBe(true)
  await ui.unmount()
})
