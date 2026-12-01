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
} // fmt: skip

// Stands in for the engine and the file system: each `$` call the mod makes is answered here.
function fakeEngine(on: Parameters<TestBody>[1]): Engine {
  const files = new Map<string, string>()
  const store = new Map<string, unknown>()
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
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('turn.abort', (_, e) => {
    aborted.push(e.turnId)
    return { value: undefined }
  })
  on('session.stop', (_, e) => ({ isTurnRunning: e.isTurnRunning }))
  on('process.hookEnv', () => ({ value: { CLAUDE_CODE_SESSION_ID: 'sess-1234', CLAUDE_PID: '4242' } }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/t' : undefined }))
  on('process.run', async (_, e) => {
    const argv = [...e.argv]
    runs.push(argv)
    // The hold's wait loop must give the test's presses a turn.
    if (argv[0] === 'sh' && argv[2]?.includes('sleep 1')) await new Promise(resolve => setTimeout(resolve, 2))
    if (argv[0] === 'rm') {
      await new Promise(resolve => setTimeout(resolve, 1)) // a real rm is a process: other work runs first
      argv.slice(2).forEach(path => files.delete(path))
    }
    if (argv[0] === 'mv' && argv[2] && argv[3]) {
      files.set(argv[3], files.get(argv[2]) ?? '')
      files.delete(argv[2])
    }
    if (argv[0] === 'sh' && argv[2]?.includes('printf') && argv[3]) files.set(argv[3], `${files.get(argv[3]) ?? ''}${argv.slice(4).map(line => `${line}\n`).join('')}`)
    const exitCode = argv[0] === 'python3' && failing.has(argv[2] ?? '') ? 1 : 0
    return { value: { exitCode, stdout: '123\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', () => ({ value: { command: 'timelord' } }))
  on('tool.call', () => ({ result: {}, text: 'ok' }))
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
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    if (failing.has(e.path)) throw new Error('disk full')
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
  return { files, store, runs, aborted, submitted, toasts, failing, appended, refusal, logs, notices, clock }
}

function helperCalls(engine: Engine, command: string): string[][] {
  return engine.runs.filter(argv => argv[0] === 'python3' && argv[2] === command)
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
  expect((await ui.find({ key: 'pending' }))?.text).toBe('1 pending')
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
  expect((await ui.find({ key: 'pending' }))?.text).toBe('2 pending')

  await ui.press({ key: 'pending' })
  expect((await ui.find({ type: 'Text', text: /^two$/ }))?.text).toBe('two')
  await ui.press({ key: 'discard-0' })
  expect(engine.files.get(notesFile)).toBe('two\n')
  expect((await ui.find({ key: 'pending' }))?.text).toBe('1 pending')

  await ui.press({ key: 'discard-0' })
  expect(engine.files.has(notesFile)).toBe(false)
  expect(await ui.find({ key: 'pending' })).toBeUndefined()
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

test('the note field is open at first, and the steer button hides and shows it and stores the choice', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ key: 'note' })).toBeDefined()

  await ui.press({ key: 'addnote' })
  expect(await ui.find({ key: 'note' })).toBeUndefined()
  expect(engine.store.get('showNote')).toBe(false)
  await ui.press({ key: 'addnote' })
  expect(await ui.find({ key: 'note' })).toBeDefined()
  expect(engine.store.get('showNote')).toBe(true)
  await ui.unmount()
})

test('a note field hidden in an earlier session stays hidden when a session starts', async ($, on) => {
  const engine = fakeEngine(on)
  engine.store.set('showNote', false)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ key: 'note' })).toBeUndefined()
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
  expect(engine.toasts[0]).toContain('Note sent')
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

  expect(engine.appended).toEqual([])
  expect(engine.toasts).toEqual(['Your note was not delivered (a policy forbids it): Note from the user, sent while you were working:\nuse staging'])
  expect(engine.logs).toEqual(['📨 Steer note not delivered (a policy forbids it): use staging'])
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

test('the main agent reads a held note beside its tool result', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)

  const call = $.tool.call({ tool: 'Bash', command: 'true', tool_use_id: 'tool-1' })
  await ui.press({ key: 'play' })
  const ran = await call

  expect(ran.context).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.appended).toEqual([])
  expect(engine.logs).toContain('📨 Steer note sent beside the tool result: use staging')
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
  expect(await ui.find({ key: 'pending' })).toBeUndefined()
  await ui.unmount()
})

test('a note added while a tool waits to start in Pause reaches Claude beside that tool result after Play', async ($, on) => {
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

  expect(ran.context).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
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
  await new Promise(resolve => setTimeout(resolve, 10))

  expect(engine.appended).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(engine.files.has(`${DIR}/notes/sess-1234.txt`)).toBe(false)
})

test('notes still queued when Play is pressed with Claude idle go out as a new prompt', async ($, on) => {
  const engine = fakeEngine(on)
  const ui = await holdWithNote($, engine)
  await $.session.stop({ isTurnRunning: true })
  await $.turn.complete({ turnId: 'turn-1', reason: 'aborted', answer: '', durationMs: 5, isAborted: true })

  await ui.press({ key: 'play' })

  expect(engine.submitted).toEqual(['Note from the user, added while this session was paused:\nuse staging'])
  expect(await ui.find({ key: 'pending' })).toBeUndefined()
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
  expect((await ui.find({ key: 'pending' }))?.text).toBe('1 pending')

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
  expect(await steer('steer one more thing')).toBe('Steer note sent; Claude reads it at its next step: one more thing')
  expect(engine.appended).toEqual(['Note from the user, sent while you were working:\none more thing'])

  await steer('hold')
  expect(await steer('StEeR use  staging')).toBe('Steer note queued; Claude reads it when you resume: use staging')
  expect(engine.files.get(`${DIR}/notes/sess-1234.txt`)).toBe('use staging\n')
})

test('/timelord steer without a note says how to write one, and a refused note is reported', async ($, on) => {
  const engine = fakeEngine(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  expect((await $.command.run({ command: 'timelord', args: 'steer' })).text).toBe('Write the note after the command: /timelord steer <note>.')
  engine.refusal.reason = 'a policy forbids it'
  expect((await $.command.run({ command: 'timelord', args: 'steer use staging' })).text).toBe('Steer note not delivered: use staging')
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

test('a note stops waiting once a request of the main loop carries it', async ($, on) => {
  const engine = fakeEngine(on)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
  await $.command.run({ command: 'timelord', args: 'steer use staging' })
  expect(JSON.parse(engine.files.get(INFLIGHT) ?? '{}')).toEqual({ pid: 4242, pidStart: '123', notes: ['use staging'] })

  for await (const _chunk of $.turn.step({ turnId: 'turn-1', index: 1, model: 'haiku', messageCount: 2 })) continue

  expect(engine.files.has(INFLIGHT)).toBe(false)
})

test('a note sent while a step clears the waiting notes stays recorded', async ($, on) => {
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

  expect(JSON.parse(engine.files.get(INFLIGHT) ?? '{}').notes).toEqual(['second'])
})

test('a note still counts as sent when its waiting record cannot be written', async ($, on) => {
  const engine = fakeEngine(on)
  engine.failing.add(INFLIGHT)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })

  const sent = await $.command.run({ command: 'timelord', args: 'steer use staging' })

  expect(sent.text).toBe('Steer note sent; Claude reads it at its next step: use staging')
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
  expect(engine.runs.some(argv => argv[0] === 'mv' && argv[3]?.endsWith('.discard'))).toBe(true)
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
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 'turn-1', text: 'go' })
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
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(JSON.parse(engine.files.get(STATE) ?? '{}').flag).toBe('stop')
  expect(engine.aborted).toEqual([])

  engine.files.set(control, JSON.stringify({ flag: 'stop', seq: '2', by: 'cli' }))
  await new Promise(resolve => setTimeout(resolve, 10))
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
