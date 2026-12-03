import { expect, test } from 'claude-code/testing'

import type { View } from '../types'

const BAND = {
  plugin: 'timelord',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 12,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 12 },
    view: {},
    rows: [],
  },
} as const

const NOW = 1_800_000_000_000
const plain = (text?: string) => text?.replaceAll('\u00a0', '').trim()
type Node = { props: Record<string, unknown>; children: Node[] }
const keysIn = (node: unknown): string[] =>
  typeof node !== 'object' || node === null ? [] : [String((node as Node).props?.key), ...((node as Node).children ?? []).flatMap(keysIn)]
// The row of buttons, wherever the band puts it.
const headerOf = (root: Node): Node => root.children.find(child => keysIn(child).includes('harder'))!

function viewOf(overrides: Partial<View>): View {
  return {
    flag: 'play', sinceMs: NOW, nowMs: NOW, windowEndsAtMs: null, windowTotalMs: null, windowLabel: '',
    costText: '', notes: 0, noteLines: [], isPendingOpen: false, noteRows: 1, noteDraft: '', isTurnRunning: true, willSendContinue: false, sentPrompt: null, armedFlag: null, armedUntilMs: 0, freezeWindowS: 0, holdPhase: null, stopPhase: null,
    showInfo: false, showKeys: false, isNoteOpen: false, litArrow: null, ring: 'idle', ringArmedUntilMs: 0, sessionShort: 'abcd1234', problem: null, ...overrides,
  } // fmt: skip
}

for (const surface of ['terminal', 'vscode'] as const) {
  test(`play shows the five states in slider order and the steer button on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({}), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const keys = (await ui.findAll({ type: 'Button' })).map(button => button.key)
    expect(keys).toEqual(['info', 'keys', 'softer', 'play', 'hold', 'pause', 'freeze', 'stop', 'harder', 'addnote', 'pending', 'ring'])
    expect(await ui.find({ type: 'Text', text: /^Timelord$/ })).toBeUndefined()
    expect(await ui.find({ type: 'Input' })).toBeUndefined()
    await ui.unmount()
  })

  test(`the info text is hidden by default and shown when switched on on ${surface}`, async ($, on) => {
    let shown = viewOf({})
    on('state.get', () => ({ value: { value: shown, version: 1 } }))

    const hidden = await $.ui.mount({ ...BAND, surface })
    expect(await hidden.find({ type: 'Text', text: /Running normally/ })).toBeUndefined()
    expect((await hidden.find({ key: 'pause' }))?.text).toBe('⏸️')
    await hidden.unmount()

    shown = viewOf({ showInfo: true })
    const info = await $.ui.mount({ ...BAND, surface })
    expect((await info.find({ type: 'Text', text: /Running normally/ }))?.text).toBe('Running normally.')
    expect((await info.find({ key: 'pause' }))?.text).toBe('⏸️ Pause')
    await info.unmount()
  })

  test(`only the chosen state is filled, the others are outlines on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'pause' }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const dim = Object.fromEntries((await ui.findAll({ type: 'Button' })).map(button => [button.key, button.props.dimColor === true]))
    expect(dim).toEqual({ softer: true, play: true, hold: true, pause: false, freeze: true, stop: true, harder: true, info: true, keys: true, ring: true, addnote: true, pending: true })
    await ui.unmount()
  })

  test(`info, keys and Steer are filled while on on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ showInfo: true, showKeys: true, isNoteOpen: true }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const dim = Object.fromEntries((await ui.findAll({ type: 'Button' })).map(button => [button.key, button.props.dimColor === true]))
    expect([dim.info, dim.keys, dim.addnote]).toEqual([false, false, false])
    await ui.unmount()
  })

  test(`a pressed arrow is filled, the other stays dim on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ litArrow: 'harder' }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect([(await ui.find({ key: 'softer' }))?.props.dimColor, (await ui.find({ key: 'harder' }))?.props.dimColor]).toEqual([true, false])
    await ui.unmount()
  })

  test(`hold shows its countdown, cost and note box on ${surface}`, async ($, on) => {
    const paused = viewOf({
      flag: 'hold', holdPhase: 'held', windowEndsAtMs: NOW + 125_000, windowTotalMs: 3_600_000, windowLabel: 'prompt cache',
      costText: 'Resume in the window: 0 extra.', notes: 2, isNoteOpen: true,
    }) // fmt: skip
    on('state.get', () => ({ value: { value: paused, version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    // The surface draws Progress and Input from its own primitives, so they are found by text and key.
    expect((await ui.find({ type: 'Text', text: /^2:05 left$/ }))?.text).toBe('2:05 left')
    expect(await ui.find({ key: 'note' })).toBeDefined()
    expect((await ui.find({ key: 'pending' }))?.text).toBe('📬')
    expect(await ui.find({ key: 'addnote' })).toBeDefined()
    await ui.unmount()
  })

  test(`info leads the row, the slider follows and Steer, the queue and the bell end it on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', showInfo: true }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const keys = (await ui.findAll({ type: 'Button' })).map(button => button.key)
    expect(keys).toEqual(['info', 'keys', 'softer', 'play', 'hold', 'pause', 'freeze', 'stop', 'harder', 'addnote', 'pending', 'ring'])
    await ui.unmount()
  })

  test(`the key row names the focus chord and each button's key on ${surface}`, async ($, on) => {
    let shown = viewOf({})
    on('state.get', () => ({ value: { value: shown, version: 1 } }))

    const hidden = await $.ui.mount({ ...BAND, surface })
    expect(await hidden.find({ type: 'Text', text: /Ctrl/ })).toBeUndefined()
    await hidden.unmount()

    shown = viewOf({ showKeys: true })
    const row = await $.ui.mount({ ...BAND, surface })
    expect((await row.find({ type: 'Text', text: /Ctrl/ }))?.text).toBe('Ctrl · X · ⇥')
    const texts = (await row.findAll({ type: 'Text' })).map(text => text.text)
    expect(['←', 'A', 'S', 'D', 'F', 'G', 'B', 'N', 'M', '→'].every(key => texts.includes(key))).toBe(true)
    const hotkeys = Object.fromEntries((await row.findAll({ type: 'Button' })).map(button => [button.key, button.props.hotkey]))
    expect(hotkeys).toMatchObject({ play: 'a', hold: 's', pause: 'd', freeze: 'f', stop: 'g', addnote: 'b', pending: 'n', ring: 'm' })
    await row.unmount()
  })

  test(`the queue button is always there: 📫 with no note queued, 📬 with some, transparent when empty on ${surface}`, async ($, on) => {
    let shown = viewOf({ flag: 'hold', holdPhase: 'held' })
    on('state.get', () => ({ value: { value: shown, version: 1 } }))
    const empty = await $.ui.mount({ ...BAND, surface })
    expect([(await empty.find({ key: 'pending' }))?.text, (await empty.find({ key: 'pending' }))?.props.dimColor]).toEqual(['📫', true])
    await empty.unmount()

    shown = { ...shown, notes: 1 }
    const full = await $.ui.mount({ ...BAND, surface })
    expect([(await full.find({ key: 'pending' }))?.text, (await full.find({ key: 'pending' }))?.props.dimColor]).toEqual(['📬', false])
    await full.unmount()
  })

  test(`with the info shown Steer, the queue and the bell keep only their emoji, as ℹ️ and ⌨️ do, and the info text takes one row for the state and one for its cost on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', showInfo: true, notes: 2, costText: 'cost' }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect([(await ui.find({ key: 'addnote' }))?.text, (await ui.find({ key: 'pending' }))?.text, (await ui.find({ key: 'ring' }))?.text]).toEqual(['📨', '📬', '🔔'])
    expect((await ui.find({ type: 'Text', text: /Finishes this step/ }))?.props.wrap).toBe('truncate-end')
    await ui.unmount()
  })

  test(`in both modes the slider is as far from each end group as from the other on ${surface}`, async ($, on) => {
    let shown = viewOf({})
    on('state.get', () => ({ value: { value: shown, version: 1 } }))
    const headerIn = async (): Promise<Node> => {
      const ui = await $.ui.mount({ ...BAND, surface })
      const header = headerOf((await ui.drawn()) as Node)
      await ui.unmount()
      return header
    }

    for (const isInfo of [false, true]) {
      shown = viewOf({ flag: 'hold', holdPhase: 'held', notes: 2, showInfo: isInfo })
      const header = await headerIn()
      expect(header.props.justifyContent).toBe('space-between')
      expect(header.children).toHaveLength(3)
      expect(header.children.map(child => child.props.flexGrow)).toEqual([undefined, undefined, undefined])
    }
  })

  test(`the end group is Steer, the queue and the bell, as far apart as ℹ️ and ⌨️ are, on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', notes: 2 }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })
    const header = headerOf((await ui.drawn()) as Node)
    const [left, , right] = header.children
    const infoRow = left!.children[0]!

    expect(keysIn(right!).filter(key => key === 'pending' || key === 'ring' || key === 'addnote')).toEqual(['addnote', 'pending', 'ring'])
    expect(right!.props.gap).toBe(infoRow.props.gap)
    expect((await ui.findAll({ key: 'pending' })).length).toBe(1)
    await ui.unmount()
  })

  test(`all the buttons share one row that never wraps, on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', notes: 2, showInfo: true }), version: 1 }}))
    const ui = await $.ui.mount({ ...BAND, surface })

    const header = headerOf((await ui.drawn()) as Node)
    expect(header.props.flexWrap).toBe('nowrap')
    expect(['info', 'harder', 'addnote', 'pending', 'ring'].every(key => keysIn(header).includes(key))).toBe(true)
    await ui.unmount()
  })

  test(`the text is at the top, the countdown directly above the buttons, the note field and then the queued notes below them on ${surface}`, async ($, on) => {
    const held = viewOf({
      flag: 'hold', holdPhase: 'held', showInfo: true, windowEndsAtMs: NOW + 125_000, windowTotalMs: 3_600_000,
      windowLabel: 'prompt cache', notes: 2, noteLines: ['check the logs', 'use staging'], isPendingOpen: true, isNoteOpen: true,
    }) // fmt: skip
    on('state.get', () => ({ value: { value: held, version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })
    const root = (await ui.drawn()) as Node
    const rowOf = (key: string) => root.children.findIndex(child => keysIn(child).includes(key))
    const textRow = root.children.findIndex(child => JSON.stringify(child).includes('Finishes this step'))
    const countdownRow = root.children.findIndex(child => JSON.stringify(child).includes('2:05 left'))

    expect(textRow).toBe(0)
    expect(rowOf('harder')).toBe(countdownRow + 1)
    expect(rowOf('note')).toBeGreaterThan(rowOf('harder'))
    expect(rowOf('discard-0')).toBe(root.children.length - 1)
    await ui.unmount()
  })

  test(`the Send button is a hair space wider each side in the panel, plain in the terminal, on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ isNoteOpen: true }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect((await ui.find({ key: 'note' }))?.props.submitLabel).toBe(surface === 'terminal' ? 'Send' : '\u200aSend\u200a')
    await ui.unmount()
  })

  test(`once stopped, the info text no longer offers a second press on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'stop', stopPhase: 'stopped', showInfo: true }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect((await ui.find({ type: 'Text', text: /^Ends the turn after the running step\.$/ }))).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /press again/ })).toBeUndefined()
    await ui.unmount()
  })

  test(`an open queued list offers a discard button for each note on ${surface}`, async ($, on) => {
    let shown = viewOf({ flag: 'hold', holdPhase: 'held', notes: 2, noteLines: ['check the logs', 'use staging'] })
    on('state.get', () => ({ value: { value: shown, version: 1 } }))

    const closed = await $.ui.mount({ ...BAND, surface })
    expect((await closed.find({ key: 'pending' }))?.text).toBe('📬')
    expect(await closed.find({ key: 'discard-0' })).toBeUndefined()
    expect((await closed.find({ key: 'pending' }))?.props.dimColor).toBe(false) // filled until pressed
    await closed.unmount()

    shown = { ...shown, isPendingOpen: true }
    const open = await $.ui.mount({ ...BAND, surface })
    expect((await open.find({ key: 'pending' }))?.props.dimColor).toBe(true) // transparent once pressed
    expect((await open.find({ key: 'discard-0' }))?.props.dimColor).not.toBe(true) // each discard button is filled
    expect(await open.find({ key: 'discard-0' })).toBeDefined()
    expect(await open.find({ key: 'discard-1' })).toBeDefined()
    expect((await open.find({ type: 'Text', text: /use staging/ }))?.text).toBe('use staging')
    await open.unmount()
  })

  test(`the note field stays closed until the steer button is pressed on ${surface}`, async ($, on) => {
    let shown = viewOf({ flag: 'hold', holdPhase: 'held' })
    on('state.get', () => ({ value: { value: shown, version: 1 } }))

    const compact = await $.ui.mount({ ...BAND, surface })
    expect(await compact.find({ key: 'note' })).toBeUndefined()
    expect((await compact.find({ key: 'addnote' }))?.text).toBe('📨')
    await compact.unmount()

    shown = { ...shown, showInfo: true }
    const info = await $.ui.mount({ ...BAND, surface })
    expect(plain((await info.find({ key: 'addnote' }))?.text)).toBe('📨')
    await info.unmount()
  })

  test(`an armed freeze warns before freezing on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ armedFlag: 'freeze', armedUntilMs: NOW + 4000, freezeWindowS: 140 }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect((await ui.find({ type: 'Text', text: /again to freeze/ }))?.text).toContain('2:20')
    await ui.unmount()
  })

  test(`an armed freeze with too little free window says it will hold instead on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ armedFlag: 'freeze', armedUntilMs: NOW + 4000, freezeWindowS: 0 }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect((await ui.find({ type: 'Text', text: /again to hold/ }))?.text).toBe('Press ❄️ again to hold: too little free window is left to freeze safely.')
    await ui.unmount()
  })

  test(`the bell is transparent when idle and after a negative answer, filled while the work will be continued on ${surface}`, async ($, on) => {
    let shown = viewOf({})
    on('state.get', () => ({ value: { value: shown, version: 1 } }))
    const dimmed: Record<string, boolean | undefined> = {}
    for (const ring of ['idle', 'asking', 'saved', 'continuing'] as const) {
      shown = viewOf({ ring })
      const ui = await $.ui.mount({ ...BAND, surface })
      dimmed[ring] = (await ui.find({ key: 'ring' }))?.props.dimColor as boolean | undefined
      await ui.unmount()
    }

    expect(dimmed).toEqual({ idle: true, asking: true, saved: true, continuing: false })
  })

  test(`the bell blinks every second while reserved and while the question is awaited on ${surface}`, async ($, on) => {
    let shown = viewOf({})
    on('state.get', () => ({ value: { value: shown, version: 1 } }))
    const seen: Record<string, (boolean | undefined)[]> = {}
    for (const ring of ['reserved', 'pending'] as const) {
      seen[ring] = []
      for (const nowMs of [NOW, NOW + 1000, NOW + 2000]) {
        shown = viewOf({ ring, nowMs })
        const ui = await $.ui.mount({ ...BAND, surface })
        seen[ring]!.push((await ui.find({ key: 'ring' }))?.props.dimColor as boolean | undefined)
        await ui.unmount()
      }
    }

    expect(seen).toEqual({ reserved: [false, true, false], pending: [false, true, false] })
  })

  test(`the first press of the bell says what the second one does on ${surface}`, async ($, on) => {
    let shown = viewOf({ ringArmedUntilMs: NOW + 4000 })
    on('state.get', () => ({ value: { value: shown, version: 1 } }))

    const play = await $.ui.mount({ ...BAND, surface })
    expect((await play.find({ type: 'Text', text: /again to ring/ }))?.text).toBe(
      'Press 🔔 again to ring for Last call: Claude saves its work and stops, then you choose what to do at the reset.',
    )
    await play.unmount()

    shown = viewOf({ flag: 'hold', holdPhase: 'held', ringArmedUntilMs: NOW + 4000 })
    const hold = await $.ui.mount({ ...BAND, surface })
    expect((await hold.find({ type: 'Text', text: /again to ring/ }))?.text).toContain('It rings when Timelord is back on Play.')
    await hold.unmount()

    shown = viewOf({ ringArmedUntilMs: NOW - 1 })
    const expired = await $.ui.mount({ ...BAND, surface })
    expect(await expired.find({ type: 'Text', text: /again to ring/ })).toBeUndefined()
    await expired.unmount()
  })
}

test('Hold blinks green while the step finishes, then shows the empty hourglass in yellow', async ($, on) => {
  const draining = viewOf({ flag: 'hold', holdPhase: 'draining', showInfo: true })
  let shown = draining
  on('state.get', () => ({ value: { value: shown, version: 1 } }))

  const lit = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const litName = await lit.find({ type: 'Text', text: /^Hold$/ })
  const litButton = await lit.find({ key: 'hold' })
  expect([litName?.props.backgroundColor, litButton?.text, litButton?.props.dimColor]).toEqual(['green', '⏳ Hold', false])
  await lit.unmount()

  shown = { ...draining, nowMs: NOW + 1000 }
  const dim = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await dim.find({ type: 'Text', text: /^Hold$/ }))?.props.backgroundColor).toBeUndefined()
  expect((await dim.find({ key: 'hold' }))?.props.dimColor).toBe(true)
  await dim.unmount()

  shown = { ...draining, holdPhase: 'held' }
  const held = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const heldName = await held.find({ type: 'Text', text: /^Hold$/ })
  const heldButton = await held.find({ key: 'hold' })
  expect([heldName?.props.backgroundColor, heldButton?.text, heldButton?.props.dimColor]).toEqual(['yellow', '⌛ Hold', false])
  await held.unmount()
})
