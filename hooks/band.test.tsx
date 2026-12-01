import { expect, test } from 'claude-code/testing'

import type { View } from '../types'
import { emOf } from './window'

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

function viewOf(overrides: Partial<View>): View {
  return {
    flag: 'play', sinceMs: NOW, nowMs: NOW, windowEndsAtMs: null, windowTotalMs: null, windowLabel: '',
    costText: '', notes: 0, noteLines: [], isPendingOpen: false, noteRows: 1, noteDraft: '', isTurnRunning: true, willSendContinue: false, sentPrompt: null, armedFlag: null, armedUntilMs: 0, freezeWindowS: 0, holdPhase: null, stopPhase: null,
    showInfo: false, showKeys: false, isNoteOpen: false, litArrow: null, sessionShort: 'abcd1234', problem: null, ...overrides,
  } // fmt: skip
}

for (const surface of ['terminal', 'vscode'] as const) {
  test(`play shows the five states in slider order and the steer button on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({}), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const keys = (await ui.findAll({ type: 'Button' })).map(button => button.key)
    expect(keys).toEqual(['info', 'keys', 'softer', 'play', 'hold', 'pause', 'freeze', 'stop', 'harder', 'addnote'])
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
    expect(dim).toEqual({ softer: true, play: true, hold: true, pause: false, freeze: true, stop: true, harder: true, info: true, keys: true, addnote: true })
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
    expect((await ui.find({ key: 'pending' }))?.text).toBe('2 pending')
    expect(await ui.find({ key: 'addnote' })).toBeDefined()
    await ui.unmount()
  })

  test(`info leads the row, the slider follows and the steer button ends it on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', showInfo: true }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const keys = (await ui.findAll({ type: 'Button' })).map(button => button.key)
    expect(keys).toEqual(['info', 'keys', 'softer', 'play', 'hold', 'pause', 'freeze', 'stop', 'harder', 'addnote'])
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
    expect(['←', 'A', 'S', 'D', 'F', 'G', 'M', '→'].every(key => texts.includes(key))).toBe(true)
    const hotkeys = Object.fromEntries((await row.findAll({ type: 'Button' })).map(button => [button.key, button.props.hotkey]))
    expect(hotkeys).toMatchObject({ play: 'a', hold: 's', pause: 'd', freeze: 'f', stop: 'g', addnote: 'm' })
    await row.unmount()
  })

  test(`pending notes end the info row on ${surface}`, async ($, on) => {
    const shown = viewOf({ flag: 'hold', holdPhase: 'held', showInfo: true, notes: 1 })
    on('state.get', () => ({ value: { value: shown, version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    expect(plain((await ui.find({ key: 'pending' }))?.text)).toBe('1 pending')
    await ui.unmount()
  })

  test(`Steer and pending are the same width and the info text takes two rows at most on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', showInfo: true, notes: 2, costText: 'cost' }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })

    const steer = (await ui.find({ key: 'addnote' }))?.text ?? ''
    const pending = (await ui.find({ key: 'pending' }))?.text ?? ''
    expect(Math.abs(emOf(steer) - emOf(pending))).toBeLessThan(0.15)
    expect((await ui.find({ type: 'Text', text: /Finishes this step/ }))?.props.maxLines).toBe(2)
    await ui.unmount()
  })

  test(`compact mode centers the slider in the band and info mode spreads the groups to its edges on ${surface}`, async ($, on) => {
    let shown = viewOf({})
    on('state.get', () => ({ value: { value: shown, version: 1 } }))
    type Node = { props: Record<string, unknown>; children: Node[] }
    const headerIn = async (): Promise<Node> => {
      const ui = await $.ui.mount({ ...BAND, surface })
      const header = ((await ui.drawn()) as Node).children[0]!
      await ui.unmount()
      return header
    }

    for (const flagState of [viewOf({}), viewOf({ flag: 'hold', holdPhase: 'held', notes: 2 })]) {
      shown = flagState
      const compact = await headerIn()
      const [left, , right] = compact.children
      expect(left!.props).toMatchObject({ width: 0, minWidth: 10, flexGrow: 1 })
      expect(right!.props).toMatchObject({ width: 0, minWidth: 10, flexGrow: 1 })
      expect([left!.props.paddingLeft, left!.props.paddingRight, right!.props.paddingLeft, right!.props.paddingRight]).toEqual([undefined, undefined, undefined, undefined])

      shown = { ...flagState, showInfo: true }
      const info = await headerIn()
      expect(info.props.justifyContent).toBe('space-between')
      expect(info.children).toHaveLength(3)
      expect(info.children.map(child => child.props.flexGrow)).toEqual([undefined, undefined, undefined])
    }
  })

  test(`compact mode puts pending left of Steer, as far from it as ℹ️ is from ⌨️, on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', notes: 2 }), version: 1 } }))
    const ui = await $.ui.mount({ ...BAND, surface })
    type Node = { props: Record<string, unknown>; children: Node[] }
    const header = ((await ui.drawn()) as Node).children[0]!
    const [left, , right] = header.children
    const keysIn = (node: unknown): string[] =>
      typeof node !== 'object' || node === null ? [] : [String((node as Node).props?.key), ...((node as Node).children ?? []).flatMap(keysIn)]
    const infoRow = left!.children[0]!.children[0]!

    expect(keysIn(right!).filter(key => key === 'pending' || key === 'addnote')).toEqual(['pending', 'addnote'])
    expect(right!.props.columnGap).toBe(infoRow.props.gap)
    expect((await ui.findAll({ key: 'pending' })).length).toBe(1)
    await ui.unmount()
  })

  test(`the header wraps by groups and keeps the pending button out of it on ${surface}`, async ($, on) => {
    on('state.get', () => ({ value: { value: viewOf({ flag: 'hold', holdPhase: 'held', notes: 2, showInfo: true }), version: 1 }}))
    const ui = await $.ui.mount({ ...BAND, surface })

    const root = (await ui.drawn()) as { children: { props: Record<string, unknown>; children: unknown[] }[] }
    const header = root.children[0]!
    const keysIn = (node: unknown): string[] =>
      typeof node !== 'object' || node === null ? [] : [String((node as { props?: { key?: string } }).props?.key), ...((node as { children?: unknown[] }).children ?? []).flatMap(keysIn)]
    expect(header.props.flexWrap).toBe('wrap')
    expect(keysIn(header)).toContain('harder')
    expect(keysIn(header)).not.toContain('pending')
    expect(await ui.find({ key: 'pending' })).toBeDefined()
    await ui.unmount()
  })

  test(`an open pending list offers a discard button for each note on ${surface}`, async ($, on) => {
    let shown = viewOf({ flag: 'hold', holdPhase: 'held', notes: 2, noteLines: ['check the logs', 'use staging'] })
    on('state.get', () => ({ value: { value: shown, version: 1 } }))

    const closed = await $.ui.mount({ ...BAND, surface })
    expect((await closed.find({ key: 'pending' }))?.text).toBe('2 pending')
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
    expect(plain((await info.find({ key: 'addnote' }))?.text)).toBe('📨 Steer')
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
