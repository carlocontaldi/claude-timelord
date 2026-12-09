import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { FlagId, RingState, View } from '../types'
import { FLAGS, HELD, BAND_KEYS, STOPPED_DOES, flagById, neighbour } from './flags'
import type { Flag } from './flags'
import {
  FREEZE_MIN_S, RAISED_STREAM_STALL_SAFE_S, STREAM_STALL_SAFE_S, costText, formatLeft, freeWindow, freezeWindowS, NOTE_MAX_ROWS, noteRowsFor, noteRowChars, noteShares,
} from './window' // fmt: skip
import {
  KEEP_WORKING, LAST_CALL_PERCENT_DEFAULT, LEAVE_IT, RING_SUBAGENT_NOTE, SAVE_AND_STOP, SAVE_MS_MAX, SAVE_STEPS_MAX, SUBAGENT_NOTE, choiceOf, continuePrompt, fullestWindow, isSameWindows, isTightEdge, isWeeklyDue, lastCallOptions, lastCallQuestion, limitLabel, noteFor, pathOnLastLine, proceedQuestion, ratioBetween, requestCost, weeklyPercent, zoneName,
} from './lastcall' // fmt: skip
import type { Choice, Reading } from './lastcall'

type LastCall = {
  sessionId: string; cwd: string; transcriptPath: string; kind: string; percentUsed: number; resetsAt: string; notedAt: number
  model: string; choice: Choice | 'ask'; answeredAt?: number; isCacheWarm?: boolean; progressPath?: string; isRing: boolean
}
// An automatic Last call waits for this answer; `decision` is set once, by the person, the clock or the reset.
type ProceedAsk = { near: SessionRateLimit; key: string; question: string; isFromStep: boolean; askedAtMs: number; isCacheCold: boolean; decision?: Decision; withdraw?: () => void }
type Decision = 'go' | 'keep' | 'reset' | 'limit'

const view = atom({ plugin: 'timelord', key: 'view' } as const, null)

const TICK_MS = 1000
const WAIT_SLICE_S = 60
const PYTHONS: readonly (readonly string[])[] = [['python3'], ['python'], ['py', '-3']]
const PYTHON_CHECK = 'import sys; print(sys.version_info >= (3, 9))'
const NO_PYTHON = 'Timelord needs Python 3.9 or later on the PATH, as python3, python or py.'
const WAIT_TIMEOUT_MS = 120_000
const FAILED_AT_ONCE_MS = 1000
// Tool hooks have a 20-minute budget; past this the gate before the next request takes over.
const TOOL_HOLD_MAX_MS = 18 * 60_000
const CONFIRM_MS = 5000
// A slider arrow is drawn active for this long after a press, then dim again at the next tick.
const ARROW_LIT_MS = 1000
// Freeze, which stops the whole session, takes a second press within CONFIRM_MS.
const CONFIRMED_FLAGS: readonly FlagId[] = ['freeze']
const FREEZE_GRACE_MS = 5000
const BASH_DEFAULT_TIMEOUT_MS = 120_000
const SHELL_TOOLS: readonly string[] = ['Bash', 'PowerShell'] // the engine's tool names include PowerShell only on Windows
const SUBSCRIPTION_CACHE_TTL_S = 3600
const API_CACHE_TTL_S = 300
const NOTE_HEADER = 'Note from the user, added while this session was paused:'
const NOTE_HEADER_LIVE = 'Note from the user, sent while you were working:'
const INFO_KEY = 'showInfo'
// How long notes wait after a cancelled step for a message that was queued; none comes, they go out alone.
const HANDOVER_WAIT_MS = 1000
// A step that Play resumed claims its own notes within this; after it, the tick sends what nobody claimed.
const PLAY_SETTLE_MS = 2000
// With no answer to the Last call question, it goes ahead this long before the first prompt cache would run out.
const PROCEED_MARGIN_MS = 60_000
const TOLD_KEY = 'lastCallTold' // the windows each session was asked about, kept across a reload
// A Ring with no turn to carry its note is asked, or dropped, after this.
const RING_IDLE_MAX_MS = 60_000
const RING_CUT_TEXT = 'Ring: Claude stops at its next step, and the question follows.'
const LAST_CALL_HELD_TEXT = 'Last call: Claude Code holds the note until the turn ends, so Timelord ended the turn at this step.'
const STEER_HELD_TEXT = 'Steer: Claude Code holds the note until the turn ends, so Timelord ended the turn at this step; the note starts the next one.'
// A save takes a few main requests (read, write, final answer) and some slack; each running agent finishes its request
// and sends one more to hand back. When the room the reading leaves holds less than that, Last call comes earlier, but
// at most EARLY_POINTS_MAX points before the set percentage.
const SAVE_REQUESTS_NEEDED = 6
const AGENT_REQUESTS_TO_STOP = 2
const EARLY_POINTS_MAX = 3
const RATE_CHANGES_KEPT = 4 // the cost of a point is read over the last three points the window moved
const SOLO_POINTS_MIN = 2
const USAGE_TAIL_BYTES = 64 * 1024 // about 280 readings: nearly two busy 5-hour windows (154 on 12-09)
const RESUME_PROMPT = 'Go on.'
// Goon resumes at the reset plus this; the cache must outlive both to make resuming here the cheap choice.
const RESUME_AFTER_RESET_MS = 120_000
const RATIO_KEY = 'weeklyRatio'
const EDGE_FILE = 'weekly-edge.json' // shared by every session on this machine
const RATIO_MIN_SPAN = 4 // weekly points between two crossings before the ratio is trusted
const AUTOMATED_ORIGINS = ['task-notification', 'scheduled-trigger', 'peer']
const KEYS_KEY = 'showKeys'
const NOTE_OPEN_KEY = 'showNote'
const NOTE_EMOJI = '📨'
const NOTE_KEY = 'b'
const NOTE_FIELD = 'note'
const RING_EMOJI = '🔔'
const RING_KEY = 'm'
const QUEUE_KEY = 'n'
const QUEUE_EMPTY_EMOJI = '📫'
const QUEUE_FULL_EMOJI = '📬'
const SEND_LABEL = 'Send'
const HAIR_SPACE = '\u200a' // the narrowest space: the panel's Send button one step wider, the least a label can grow
const NOTE_PLACEHOLDER = 'Steer Claude: held now, delivered when you resume'
const NOTE_PLACEHOLDER_LIVE = 'Steer Claude: sent now, delivered at the next step'
const NOTE_ITEM_CHROME = 6 // cells a discard button and its gap take
const TOO_LITTLE_TO_FREEZE = 'too little free window is left to freeze safely.'
const STOPPED_TOOL = 'Not run: the user stopped the turn before this tool started. Run it again if it is still needed.'
const STOP_NOW_TEXT = 'the reply being written is cut, running commands move to the background, and resuming costs one more request.'

type Paths = { dir: string; state: string; control: string; held: string; stopped: string; asking: string; notes: string; inflight: string; helper: string }
type Origin = 'band' | 'remote' | 'esc' | 'prompt' | 'auto-thaw'
type NoteOutcome = 'prompt' | 'live' | 'queued' | 'refused'

let paths: Paths | undefined
let python: readonly string[] = PYTHONS[0]!
let sessionId = ''
let pid = 0
let pidStart = ''
let cwd = ''
let flag: FlagId = 'play'
let flagSinceMs = 0
let mainTurnId: string | undefined
let isTurnRunning = false
let wasInterrupted = false
let stoppingTurnId: string | undefined // the main turn a first Stop ends at its next step
let wasStoppedNow = false
let openStreams = 0 // main and subagent requests overlap, so a count, not a flag
const lastRequestEndByLoop = new Map<string, number>() // main's and each running subagent's
let contextTokens = 0
let cacheTtlS = SUBSCRIPTION_CACHE_TTL_S
let streamSafeS = STREAM_STALL_SAFE_S
let freezeMaxS = Infinity
let lastCallOption: number | undefined // the `last_call_percent` plugin option
let lastCallPercent = LAST_CALL_PERCENT_DEFAULT
const lastCallWindows = new Set<string>() // the windows, by kind and reset time, this session was already told about
let lastCallDir = ''
let lastCallToAsk: LastCall | undefined // a note sent; the question waits for the main turn to end
let isLastCallRead = false // a main request has carried the note since it was sent
let ringState: RingState = 'idle'
let ringArmedUntilMs = 0 // the bell's first press, until the second must come
let isLastCallUnentered = false // a Last call note is handed over and has not entered the turn yet
let ringMarker: LastCall | undefined // the answered marker of the Ring, for a cancel or a second question
let ringPrompt: string | undefined // a Last call note sent as a prompt (an idle Ring, or sent again), until a request carries it
let ringPendingSinceMs = 0 // since when a pending Ring has waited with no turn to carry it on
let isCutRequested = false // a press while Claude saves: the next main step is cancelled and the question follows
let isLastCallCut = false // Timelord ended the turn that was reading the note
let isNoteHandedOver = false // Timelord ended the turn because Claude Code held the note back, until a later step goes out
let isPanelSurface = false // the band is drawn in the VS Code panel, whose host holds a plugin's prompt until the turn ends
let saveSteps = 0 // main requests that carried the Last call note
let saveStartMs = 0 // when the first of them went out, moved on by the time spent outside Play
let leftPlayAtMs = 0
let sessionCost = 0 // requestCost of every request this session sent, main and agents
let lastMainCost = 0
const agentCosts = new Map<string, number>() // each running agent's last request
let fiveHourSeen: { percent: number; resetsAt: string; atMs: number; cost: number } | undefined // since the last move
let fiveHourChanges: { percent: number; cost: number }[] = [] // sessionCost when the reading moved
let soloSpans: { points: number; cost: number }[] = [] // moves no other session logged a reading during
let lastCallNote = '' // the Last call note last sent, to find it among the turn's rows
let proceedAsk: ProceedAsk | undefined
let isMainAtStep = false // the main step hook runs and its request is not sent yet
type Ratio = { k: number; span: number; week: string } // 5-hour points per weekly point (a lower bound), over `span`
let ratio: Ratio | undefined
let lastReading: Reading | undefined
let firstCrossing: Reading | undefined // the first weekly crossing seen in this pair of windows
let weeklyEdge: Reading | undefined // the weekly crossing to the Last call percentage
let readingStep = 1 // 0.1 once a reading with a decimal has been seen
let mainModel: string | undefined
let freezeMaxOption: number | undefined // the `freeze_max_seconds` plugin option
let thawAtMs: number | null = null
let armedFlag: FlagId | null = null
let armedUntilMs = 0
let litArrow: 'softer' | 'harder' | null = null
let litArrowUntilMs = 0
let freezeWindowSeconds = 0
let lastControlSeq = ''
let problem: string | null = null
let isTicking = false
let showInfo = false
let showKeys = false
let bandRequestId = ''
let isNoteOpen = false
let isPendingOpen = false
let noteRows = 1
let noteDraft = ''
let sentPrompt: string | null = null
let handover: { notes: string; untilMs: number } | undefined
let commandDepth = 0
let isLogStored = false
let inflightNotes: string[] = []
let queuedNotes: string[] = [] // notes handed to the engine as a prompt that has not entered the turn yet
let refusedQueue: string | undefined // the queue as it stood when the engine last refused it
const deferredPrompts: { text: string; isUserWords: boolean }[] = []
type DeferredSend = { text: string; isRequeued: boolean; dispatch: () => void }
const deferredSends: DeferredSend[] = [] // notes for the running turn that a hook holds back until the tick
const ownPrompts = new Set<string>()
const ownQuestions = new Set<string>() // Timelord's own dialogs: no hold keeps them from the person
let homeDir = ''
let activeHolds = 0
let notesLock: Promise<unknown> = Promise.resolve()
let inflightLock: Promise<unknown> = Promise.resolve()
let toolsLock: Promise<unknown> = Promise.resolve()
let flagLock: Promise<unknown> = Promise.resolve()
let ticker: { cancel: () => void } | undefined
const toolEndsAtMs = new Map<string, number>()
const backgroundAgents = new Set<string>()
const foregroundAgents = new Set<string>() // a turn waits on them: Stop lets them finish
let pendingForegroundSpawns = 0 // the spawn returns its id before the agent's first step (seen on 2.1.340): a guard

async function run($: EngineInterface, argv: readonly string[], timeoutMs = 10_000) {
  return $.process.run(argv, { timeoutMs })
}

// Linux has python3 where Windows has python or py; the Microsoft Store's stand-in named python3 fails the check.
async function findPython($: EngineInterface): Promise<readonly string[] | undefined> {
  for (const candidate of PYTHONS) {
    const done = await run($, [...candidate, '-c', PYTHON_CHECK]).catch(() => undefined)
    if (done?.exitCode === 0 && done.stdout.trim() === 'True') return candidate
  }
  return undefined
}

// The helper also does the mod's file work, so no shell or coreutils are needed on any system.
// A Python that is not installed makes the engine reject the run: that is a failed run here, so nothing throws.
async function helper($: EngineInterface, args: readonly string[], timeoutMs = 10_000) {
  const done = await run($, [...python, paths!.helper, ...args], timeoutMs).catch((err: unknown) => {
    return { exitCode: -1, stdout: '', stderr: String(err), isStdoutTruncated: false, isStderrTruncated: false }
  })
  if (done.exitCode !== 0 && problem !== NO_PYTHON) problem = `timelordctl ${args[0]} failed: ${done.stderr.trim().slice(0, 160)}`
  return done
}

async function isHeld($: EngineInterface): Promise<boolean> {
  return paths !== undefined && $.fs.exists(paths.held)
}

async function setHeld($: EngineInterface, isOn: boolean): Promise<void> {
  if (isOn) await $.fs.write(paths!.held, String(Date.now()))
  else await helper($, ['rm', paths!.held])
}

// Background agents wait on this file under Stop; the turn Stop ends waits on nothing, so a failed write only warns.
async function setStopped($: EngineInterface, isOn: boolean): Promise<void> {
  if (!isOn) {
    await helper($, ['rm', paths!.stopped])
    return
  }
  await $.fs.write(paths!.stopped, String(Date.now())).catch(err => {
    $.ui.toast(`Stop could not write its file (${err}), so background agents keep running.`)
  })
}

// One freeze or thaw at a time: a sweep that overlaps a thaw would re-freeze shells after leaving Pause.
function withToolsLock<T>(work: () => Promise<T>): Promise<T> {
  const done = toolsLock.then(work)
  toolsLock = done.catch(() => undefined)
  return done
}

async function sweepTools($: EngineInterface): Promise<void> {
  await withToolsLock(async () => {
    if (flag === 'pause') await helper($, ['pause-tools', '--session', sessionId])
  })
}

async function thawTools($: EngineInterface): Promise<void> {
  await withToolsLock(() => helper($, ['resume-tools', '--session', sessionId]))
}

// $.clock.sleep would spend the hook's 10 s budget; time inside $.process.run does not.
async function holdWhileHeld($: EngineInterface, signal: AbortSignal, where: string, maxMs = Infinity, path = paths!.held): Promise<number> {
  const startedAt = await $.clock.now()
  $.ui.log(`${stateOf(flag)} ${where}`)
  activeHolds += 1
  try {
    await refresh($) // Hold turns from blinking green to yellow as soon as it lands
    while (!signal.aborted && paths && (await $.fs.exists(path)) && (await $.clock.now()) - startedAt < maxMs) {
      const sliceStartedAt = await $.clock.now()
      const waited = await helper($, ['wait-held', '--path', path, '--seconds', String(WAIT_SLICE_S)], WAIT_TIMEOUT_MS)
      // A helper that fails at once (no Python, a missing script) would make this loop spin: the band shows why.
      if (waited.exitCode !== 0 && (await $.clock.now()) - sliceStartedAt < FAILED_AT_ONCE_MS) break
    }
  } finally {
    activeHolds -= 1
  }
  return (await $.clock.now()) - startedAt
}

// Hold blinks green while the current step is still running and turns yellow once it has landed.
function look(f: Flag, shown: View): Flag {
  if (f.id === 'stop' && shown.stopPhase === 'stopped') return { ...f, does: STOPPED_DOES } // a second press has nothing left to stop
  return f.id === 'hold' && shown.holdPhase === 'held' ? { ...f, ...HELD } : f
}

function claimNotes($: EngineInterface): Promise<string | undefined> {
  const claim = notesLock.then(async () => {
    if (!paths || !(await $.fs.exists(paths.notes))) return undefined
    isPendingOpen = false
    const claimed = `${paths.notes}.${Date.now()}.claimed`
    await helper($, ['mv', paths.notes, claimed])
    const text = (await $.fs.read(claimed)).trim()
    await helper($, ['rm', claimed])
    return text ? `${NOTE_HEADER}\n${text}` : undefined
  })
  notesLock = claim.catch(() => undefined)
  return claim
}

// A claimed note is its header line, then one queued line per note.
function noteBody(notes: string): string {
  return notes.split('\n').slice(1).join(' · ')
}

async function readNoteLines($: EngineInterface): Promise<string[]> {
  if (!paths || !(await $.fs.exists(paths.notes))) return []
  return (await $.fs.read(paths.notes)).split('\n').filter(line => line.trim())
}

// Drops the first queued line equal to `line`: the file is moved aside like a claim and the rest appended back,
// so a `timelordctl note` written in between lands in the new file and is kept.
async function discardNote($: EngineInterface, line: string): Promise<void> {
  const discard = notesLock.then(async () => {
    if (!paths || !(await $.fs.exists(paths.notes))) return
    const aside = `${paths.notes}.${Date.now()}.discard`
    await helper($, ['mv', paths.notes, aside])
    const lines = (await $.fs.read(aside)).split('\n').filter(entry => entry.trim())
    await helper($, ['rm', aside])
    const at = lines.indexOf(line)
    if (at >= 0) lines.splice(at, 1)
    if (lines.length > 0) await helper($, ['append', paths.notes, '--', ...lines])
  })
  notesLock = discard.catch(() => undefined)
  await discard
  await refresh($)
}

// Rows for a field that wraps, and the draft for a preview where the field is one line; neither touches the files.
async function trackDraft($: EngineInterface, text: string, columns: number): Promise<void> {
  noteDraft = text
  noteRows = noteRowsFor(text, columns)
  await update($, view, current => (current ? { ...current, noteDraft, noteRows } : current))
}

function resetDraft(): void {
  noteRows = 1
  noteDraft = ''
}

async function togglePending($: EngineInterface): Promise<void> {
  isPendingOpen = !isPendingOpen
  await refresh($)
}

// The person's own words enter the running turn as their prompt (`asUser`), so the model reads them as theirs: the engine
// frames a plugin's own row "not from the user". The call settles only when the prompt has entered, at the turn's next
// step, so it is never awaited: a hook or the tick would stall behind a running tool.
type UserWords = {
  isRequeued?: boolean
  isInHook?: boolean // a tool or step hook: the engine refuses a submit there, so it waits for the tick
  isSteer?: boolean // false for Last call, which is not a note the person wrote
  onRefused?: () => Promise<void>
  onEntered?: () => Promise<void> // the prompt has entered the running turn
}

async function sendUserWords($: EngineInterface, text: string, { isRequeued = false, isInHook = false, isSteer = true, onRefused, onEntered }: UserWords = {}): Promise<void> {
  const label = isSteer ? 'Steer note' : 'Last call note'
  await record($, `${NOTE_EMOJI} ${label} sent to the conversation: ${noteBody(text)}`)
  if (isSteer) await markInflight($, text, true)
  const refuse = async (reason: string) => {
    ownPrompts.delete(text)
    if (isSteer) await dropQueued($, text)
    $.ui.toast(`${isSteer ? 'Your note' : 'The Last call note'} was not delivered (${reason}): ${text}`)
    await record($, `${NOTE_EMOJI} ${label} ${NOTE_RESULT.refused} (${reason})${isRequeued ? ', kept in the queue' : ''}: ${noteBody(text)}`)
    await onRefused?.()
  }
  const dispatch = () => {
    ownPrompts.add(text)
    void $.prompt
      .submit({ text, asUser: true, wait: false })
      .then(done => done.drop, err => String(err))
      .then(async reason => {
        if (reason !== undefined) return refuse(reason)
        if (isSteer) await dropQueued($, text)
        await onEntered?.()
      })
      .catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  }
  // The engine refuses a submit from inside a command.run hook, and from a tool or step hook, which would wait on the turn.
  if (commandDepth > 0 || isInHook) deferredSends.push({ text, isRequeued, dispatch })
  else dispatch()
}

// A note that waited for the tick goes out unless Play was left meanwhile: then it goes back to the queue, as held notes do.
function flushSends($: EngineInterface): void {
  for (const send of deferredSends.splice(0)) {
    if (send.isRequeued && flag !== 'play') void keepQueued($, send.text).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
    else send.dispatch()
  }
}

async function keepQueued($: EngineInterface, notes: string): Promise<void> {
  await dropQueued($, notes)
  await requeueNotes($, notes)
}

// A row in the main conversation, for what Timelord says itself; a subagent that resumes cannot take it.
async function appendToMain($: EngineInterface, text: string, isRequeued = false): Promise<boolean> {
  const refusal = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).then(
    done => done.deny,
    err => String(err),
  )
  if (refusal === undefined) {
    await logNotes($, text, 'to the conversation')
    await markInflight($, text)
    return true
  }
  $.ui.toast(`Your note was not delivered (${refusal}): ${text}`)
  await record($, `${NOTE_EMOJI} Steer note ${NOTE_RESULT.refused} (${refusal})${isRequeued ? ', kept in the queue' : ''}: ${noteBody(text)}`)
  return false
}

// A dim row in the chat, so what Timelord sent on your behalf stays in view; the model's copy is in the transcript.
async function logNotes($: EngineInterface, notes: string, how: string): Promise<void> {
  await record($, `${NOTE_EMOJI} Steer note sent ${how}: ${noteBody(notes)}`)
}

// The terminal stores `$.ui.log` rows in the transcript; the VS Code panel does not, so a notice keeps the row there.
async function record($: EngineInterface, text: string): Promise<void> {
  $.ui.log(text)
  if (!isLogStored) await storeNotice($, text)
}

// A transcript row the model never reads and no surface draws (2.1.332).
async function storeNotice($: EngineInterface, text: string): Promise<void> {
  const refusal = await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } }).then(
    done => done.deny,
    err => String(err),
  )
  if (refusal !== undefined) $.ui.log(`timelord: notice not stored (${refusal}): ${text}`, { to: 'debug' })
}

// A note appended to a running main loop waits in memory for its next request: a process that ends first drops it.
async function markInflight($: EngineInterface, text: string, isQueued = false): Promise<void> {
  await withInflightLock($, async () => {
    ;(isQueued ? queuedNotes : inflightNotes).push(noteBody(text))
    await writeInflight($)
  })
}

async function writeInflight($: EngineInterface): Promise<void> {
  if (inflightNotes.length + queuedNotes.length === 0) await helper($, ['rm', paths!.inflight])
  else await $.fs.write(paths!.inflight, JSON.stringify({ pid, pidStart, notes: [...inflightNotes, ...queuedNotes] }))
}

async function clearInflight($: EngineInterface): Promise<void> {
  await withInflightLock($, async () => {
    if (inflightNotes.length === 0 || !paths) return
    inflightNotes = []
    await writeInflight($)
  })
}

// The prompt that carried a note has entered the turn, or the engine refused it: it no longer waits.
async function dropQueued($: EngineInterface, text: string): Promise<void> {
  await withInflightLock($, async () => {
    const at = queuedNotes.indexOf(noteBody(text))
    if (at < 0 || !paths) return
    queuedNotes.splice(at, 1)
    await writeInflight($)
  })
}

// One change at a time, so a removal never deletes a note recorded after it began. The record is best effort:
// a failure must not turn a delivered note into an error.
function withInflightLock($: EngineInterface, work: () => Promise<void>): Promise<void> {
  const done = inflightLock.then(work)
  inflightLock = done.catch(() => undefined)
  return done.catch(err => $.ui.log(`timelord: inflight record not updated: ${err}`, { to: 'debug' }))
}

// Notes an earlier process appended that no request carried; the same process (a mod reload) still waits on them.
async function reportUncarriedNotes($: EngineInterface): Promise<void> {
  if (!(await $.fs.exists(paths!.inflight))) return
  let saved: { pid?: number; pidStart?: string; notes?: string[] } = {}
  try {
    saved = JSON.parse(await $.fs.read(paths!.inflight))
  } catch (err) {
    $.ui.log(`timelord: unreadable ${paths!.inflight}: ${err}`, { to: 'debug' })
  }
  if (saved.pid === pid && saved.pidStart === pidStart) {
    inflightNotes = saved.notes ?? []
    return
  }
  await helper($, ['rm', paths!.inflight])
  for (const note of saved.notes ?? []) {
    $.ui.toast(`Your note may not have reached Claude: the session closed before Claude's next step. ${note}`)
    await record($, `${NOTE_EMOJI} Steer note may not have reached Claude (the session closed before its next step): ${note}`)
  }
}

// A claimed note the engine refused goes back to the queue, so the next claim or the pending list still has it.
async function requeueNotes($: EngineInterface, notes: string): Promise<void> {
  const lines = notes.split('\n').slice(1) // the first line is the header
  const requeue = notesLock.then(() => helper($, ['append', paths!.notes, '--', ...lines]))
  notesLock = requeue.catch(() => undefined)
  await requeue
  await refresh($)
}

// Hands the queue to the main conversation: for notes nobody is waiting to claim.
async function deliverQueued($: EngineInterface): Promise<void> {
  refusedQueue = undefined
  const notes = await claimNotes($)
  if (!notes) return
  await sendUserWords($, notes, {
    isRequeued: true,
    onRefused: () => keepRefused($, notes),
  })
}

// A refused note goes back to the queue, and the queue waits until it changes instead of being offered every second.
async function keepRefused($: EngineInterface, notes: string): Promise<void> {
  await requeueNotes($, notes)
  refusedQueue = await $.fs.read(paths!.notes)
}

// Play with no step left to claim the queue: a running turn reads it at its next request, an idle one as a new prompt.
async function sendQueued($: EngineInterface): Promise<void> {
  if (isTurnRunning) return deliverQueued($)
  const notes = await claimNotes($)
  if (wasInterrupted) {
    wasInterrupted = false
    return submitOwn($, notes ? `${notes}\n\n${RESUME_PROMPT}` : RESUME_PROMPT, notes && noteBody(notes))
  }
  if (notes) await submitOwn($, notes, noteBody(notes))
}

// Every measure is checked. An idle main conversation is told only in Play while a background agent spends the window
// (seen 12-09: one took it from 99% to the limit unseen); otherwise the agent is held, or the next turn's first step checks.
async function onRateLimits($: EngineInterface, limits: readonly SessionRateLimit[], hasMoved: boolean): Promise<void> {
  if (!paths) return
  await learnFromReading($, limits)
  const isAgentSpending = flag === 'play' && (await isAgentRunning($)) // the note's own prompt would end a Stop
  if (isTurnRunning || isAgentSpending) await sendLastCall($, limits) // first, so the note makes the next request
  if (hasMoved) await helper($, ['append', `${paths.dir}/usage.jsonl`, '--', JSON.stringify({ at: await $.clock.now(), sessionId, limits })])
}

// Timelord's own question is never held; the one before Last call is withdrawn when the clock answers it.
function askOwn<E extends { questions: readonly { question: string }[] }, R>(e: E, next: (e: E) => Promise<R>): Promise<R> {
  const asked = proceedAsk
  if (!asked || asked.question !== e.questions[0]?.question || asked.decision) return next(e)
  const withdrawn = new Promise<R>(resolve => {
    asked.withdraw = () => resolve({ deny: 'No answer: Last call went ahead.' } as R)
  })
  return Promise.race([next(e), withdrawn])
}

// Near a usage limit, any window, a working session is told to save and stop, once per window.
async function sendLastCall($: EngineInterface, limits: readonly SessionRateLimit[], isInStepHook = false): Promise<void> {
  if (ringState === 'pending' || proceedAsk) return // the Ring's own call, or the question, is under way
  const isNew = (window: SessionRateLimit) => window.resetsAt !== undefined && !lastCallWindows.has(`${window.kind}@${window.resetsAt}`)
  const isWeeklyDueNow = await isWeeklyNear($, limits)
  const isDue = (window: SessionRateLimit) =>
    window.kind === 'seven_day' ? isWeeklyDueNow : window.kind === 'five_hour' ? isFiveHourDue(window.percentUsed) : window.percentUsed >= lastCallPercent
  const near = limits.find(window => isDue(window) && isNew(window))
  if (!near?.resetsAt) return
  const key = `${near.kind}@${near.resetsAt}`
  if (proceedAsk) return // a measure and a step that both got here: one question at a time
  lastCallWindows.add(key) // before the await, so a measure and a step cannot both send it
  const asked: ProceedAsk = { near, key, question: '', isFromStep: isInStepHook, askedAtMs: 0, isCacheCold: false }
  proceedAsk = asked
  await askToProceed($, asked)
}

// A reset makes the question moot; past the deadline (none while a request still streams) Last call goes ahead.
async function proceedByClock($: EngineInterface, nowMs: number): Promise<void> {
  const asked = proceedAsk!
  if (!asked.question) return // still being asked
  if (nowMs >= Date.parse(asked.near.resetsAt!)) return decideProceed($, 'reset', true)
  if (asked.isCacheCold || openStreams > 0 || nowMs < proceedDeadlineMs(nowMs, asked.askedAtMs)) return
  $.ui.toast('Last call: no answer before the prompt cache would run out, so Claude saves its work now.')
  await decideProceed($, 'go', true)
}

// Claude is held at its next step, every loop's, while the person decides; the tick decides when no one does. A cache
// already cold when asked has nothing left to lose, so then the question waits for the reset.
async function askToProceed($: EngineInterface, asked: ProceedAsk): Promise<void> {
  const { near } = asked
  const nowMs = await $.clock.now()
  const deadlineMs = proceedDeadlineMs(nowMs, nowMs)
  const isEarly = near.percentUsed < lastCallPercent
  asked.isCacheCold = deadlineMs <= nowMs
  asked.askedAtMs = nowMs
  const question = proceedQuestion(near.kind, near.percentUsed, isEarly, asked.isCacheCold ? Infinity : deadlineMs, Date.parse(near.resetsAt!), nowMs, zoneName())
  asked.question = question
  ownQuestions.add(question)
  await $.fs.write(paths!.asking, String(nowMs))
  $.ui.toast(`Last call: ${limitLabel(near.kind)} at ${near.percentUsed}%${isEarly ? ' (early, so the save fits)' : ''}. Claude is held until you answer.`)
  void $.ui
    .ask(question, { options: [SAVE_AND_STOP, KEEP_WORKING], header: 'Last call' })
    .then(
      answer => decideProceed($, answer === KEEP_WORKING ? 'keep' : 'go', true),
      () => decideProceed($, 'go', false), // dismissed with Esc, or no one to ask (`claude -p`): go ahead
    )
    .catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
}

// No answer: just before the first prompt cache runs out, so going ahead costs nothing more than it would have.
function proceedDeadlineMs(nowMs: number, askedAtMs: number): number {
  return (clock(nowMs).lastRequestEndedAtMs ?? askedAtMs) + cacheTtlS * 1000 - PROCEED_MARGIN_MS
}

// An answer, or the clock, ends the held main step unsent and the note starts the next turn. With no dialog to answer
// (`claude -p`) no turn may follow, so the note joins the running one.
// Only an answer is remembered across a reload: a question still open then is asked again.
async function decideProceed($: EngineInterface, decision: Decision, isDecided: boolean): Promise<void> {
  const asked = proceedAsk
  if (!asked || asked.decision) return
  asked.decision = decision
  const isHeldAtStep = isMainAtStep // read before the held step can wake and clear it
  asked.withdraw?.()
  await helper($, ['rm', paths!.asking])
  if (decision === 'go' || decision === 'keep') await storeTold($, asked.key, true)
  if (decision === 'go' && isDecided && isHeldAtStep) return
  proceedAsk = undefined
  if (decision === 'go') return goAhead($, asked.near, asked.key, asked.isFromStep)
  const label = limitLabel(asked.near.kind)
  const said = { keep: `Last call dismissed: Claude keeps working until the ${label} stops it.`, reset: `Last call dropped: your ${label} has reset.`, limit: 'Last call dropped: the limit stopped Claude first.' }
  $.ui.toast(said[decision])
  await refresh($)
}

// A step hook's own submit the engine refuses: asked from one, a note for the running turn waits for the tick.
async function goAhead($: EngineInterface, near: SessionRateLimit, key: string, isFromStep: boolean): Promise<void> {
  const putOff = async () => {
    lastCallWindows.delete(key) // tried again at the next reading
    await storeTold($, key, false)
  }
  if (flag === 'stop' && !isTurnRunning) {
    // Stop came while the question was open: the note's own prompt would end it and release the held agents.
    await putOff()
    $.ui.toast('Last call put off: Timelord is on Stop, so it asks again after Play.')
    return
  }
  $.ui.toast(`Last call: ${limitLabel(near.kind)} at ${near.percentUsed}%. Claude is being told to save its work.`)
  await deliverLastCall($, near, false, putOff, isFromStep)
}

// The main step Claude was held at is cancelled unsent, so the note is the first thing the next turn reads.
async function holdForProceed($: EngineInterface, e: { turnId: string; index: number; agentId?: string }, signal: AbortSignal) {
  const isMain = e.agentId === undefined
  try {
    if (proceedAsk && !proceedAsk.decision && (await $.fs.exists(paths!.asking))) {
      if (isMain) $.ui.log('Last call: Claude is held until you answer')
      while (!signal.aborted && (await $.fs.exists(paths!.asking))) {
        const sliceStartedAt = await $.clock.now()
        const waited = await helper($, ['wait-held', '--path', paths!.asking, '--seconds', String(WAIT_SLICE_S)], WAIT_TIMEOUT_MS)
        if (waited.exitCode !== 0 && (await $.clock.now()) - sliceStartedAt < FAILED_AT_ONCE_MS) break
      }
    }
    if (!isMain || signal.aborted || proceedAsk?.decision !== 'go') return undefined
    void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  } finally {
    if (isMain) isMainAtStep = false
  }
}

// What a reload must not forget: a window already asked about is not asked about again.
async function storeTold($: EngineInterface, key: string, isTold: boolean): Promise<void> {
  const nowMs = await $.clock.now()
  const told = Object.entries(asTold(await $.store.get(TOLD_KEY))).filter(([, resetMs]) => resetMs > nowMs)
  const others = told.filter(([entry]) => entry !== `${sessionId} ${key}`)
  const resetMs = Date.parse(key.slice(key.indexOf('@') + 1))
  await $.store.set(TOLD_KEY, Object.fromEntries(isTold ? [...others, [`${sessionId} ${key}`, resetMs]] : others))
}

function asTold(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number'))
}

// The bell, `/timelord ring` and `timelordctl ring`. Idle: two presses ring Last call now, or reserve it outside Play.
// Later presses undo what the Ring has done: a reservation, the continuation Goon was told, or the answer.
async function pressRing($: EngineInterface, isConfirmed: boolean): Promise<string | undefined> {
  if (ringState === 'reserved') {
    endRing()
    await refresh($)
    return 'Ring cancelled: it will not ring when Timelord is back on Play.'
  }
  if (ringState === 'pending') return stopForRing($, isConfirmed)
  if (ringState === 'asking') return 'The question is already open.'
  if (ringState === 'continuing') return cancelContinuation($)
  if (ringState === 'saved') return askAgain($)
  if (lastCallToAsk || isLastCallUnentered || proceedAsk) return 'A Last call is already under way.'
  const nowMs = await $.clock.now()
  if (!isConfirmed && nowMs >= ringArmedUntilMs) {
    ringArmedUntilMs = nowMs + CONFIRM_MS
    await refresh($)
    return undefined
  }
  ringArmedUntilMs = 0
  if (flag !== 'play') {
    ringState = 'reserved'
    await refresh($)
    return `Ring reserved: it rings when Timelord is back on ${stateOf('play')}. Ring again to cancel.`
  }
  const said = await ringNow($)
  await refresh($)
  return said
}

// Last call now, for the window closest to its limit; the automatic call at 99% stays free for later.
async function ringNow($: EngineInterface): Promise<string> {
  ringState = 'pending' // before any await, so two Rings cannot both send
  ringPendingSinceMs = await $.clock.now()
  const usage = await $.session.usage().catch(() => undefined)
  const near = fullestWindow(usage?.rateLimits ?? [])
  await deliverLastCall($, near, true, () => abandonRing($))
  if (!near) ringState = 'idle' // no window to ask about: no question follows
  if (!near) return 'Ring: Claude will save its work at its next step. There is no usage reading, so nothing is asked afterwards.'
  return `Ring: Claude will save its work at its next step. Your ${limitLabel(near.kind)} is at ${near.percentUsed}%; you are asked what then once it stops.`
}

// A reservation rings once Play has settled and no prompt of Timelord's own is on its way, so the question follows
// the turn that read the note.
async function ringReserved($: EngineInterface, nowMs: number): Promise<void> {
  if (ringState !== 'reserved' || flag !== 'play' || activeHolds > 0 || nowMs - flagSinceMs < PLAY_SETTLE_MS) return
  if (wasInterrupted || handover || deferredPrompts.length > 0 || deferredSends.length > 0 || ownPrompts.size > 0) return
  if (lastCallToAsk || isLastCallUnentered) {
    endRing()
    $.ui.toast('Ring dropped: a Last call is already under way.')
    return
  }
  $.ui.toast(await ringNow($))
}

// Goon reads the answer again when it acts, so a marker that says Leave it cancels what it was told.
async function cancelContinuation($: EngineInterface): Promise<string> {
  ringMarker = { ...ringMarker!, choice: 'leave', answeredAt: Date.now() }
  ringState = 'saved'
  await writeLastCall($, ringMarker)
  await refresh($)
  return 'Ring: the continuation is cancelled. Ring again to be asked once more.'
}

function askAgain($: EngineInterface): string {
  const marker: LastCall = { ...ringMarker!, choice: 'ask' }
  ringState = 'asking'
  void writeLastCall($, marker)
    .then(() => askLastCall($, marker, true))
    .catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  return 'Ring: asking again.'
}

function endRing(): void {
  ringState = 'idle'
  ringArmedUntilMs = 0
  ringMarker = undefined
  ringPrompt = undefined
  ringPendingSinceMs = 0 // a Ring being set up has none yet: the tick leaves it alone
  isCutRequested = false
}

// A press while Claude saves (two on the bell) ends the turn at its next step, so the question never waits on Claude.
async function stopForRing($: EngineInterface, isConfirmed: boolean): Promise<string> {
  if (isCutRequested) return RING_CUT_TEXT
  const nowMs = await $.clock.now()
  if (!isConfirmed && nowMs >= ringArmedUntilMs) {
    ringArmedUntilMs = nowMs + CONFIRM_MS
    await refresh($)
    return 'Claude is saving its work. Ring again to stop it at its next step and be asked now.'
  }
  ringArmedUntilMs = 0
  isCutRequested = true
  const said = isTurnRunning ? RING_CUT_TEXT : await endPendingNow($)
  await refresh($)
  return said
}

// No turn will carry the Ring on: ask now if the note reached the conversation, else drop the Ring.
async function endPendingNow($: EngineInterface): Promise<string> {
  const marker = lastCallToAsk
  if (!marker) {
    await abandonRing($)
    return 'Ring dropped: the note never reached Claude.'
  }
  await startQuestion($, marker)
  return 'Ring: asking now.'
}

async function startQuestion($: EngineInterface, marker: LastCall): Promise<void> {
  lastCallToAsk = undefined
  const isRing = ringState === 'pending'
  if (isRing) {
    ringState = 'asking'
    ringPrompt = undefined
  }
  void askLastCall($, marker, isRing).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  if (isRing) await refresh($)
}

// Whatever ended the turn decides, so a Ring never waits for a turn that will not come.
async function settleRing($: EngineInterface, reason: string, hasMarker: boolean, wasUnentered: boolean, isCarriedOn: boolean): Promise<void> {
  ringPendingSinceMs = await $.clock.now()
  if (isCarriedOn) return
  if (reason === 'aborted') {
    await abandonRing($)
    $.ui.toast('Ring cancelled: the turn was stopped before Claude read the note.')
  } else if (wasUnentered) {
    return // the engine still holds the note: it enters a turn, is refused, or the tick's wait runs out
  } else if (!hasMarker) {
    await abandonRing($)
  } else {
    resendLastCall(true)
  }
  await refresh($)
}

// The note entered after the turn's last request, so nothing read it: it goes again as a prompt, which starts a turn.
// The tick sends it, as a hook's own submit may be refused.
function resendLastCall(isRing: boolean): void {
  ringPrompt = lastCallNote = noteFor(mainModel, isRing)
  ownPrompts.add(ringPrompt)
  deferredPrompts.push({ text: ringPrompt, isUserWords: true })
}

// The turn's rows say whether a reply came after the note; a request can carry it before the mod has marked it sent.
async function isNoteAnswered($: EngineInterface): Promise<boolean> {
  if (!lastCallNote) return false
  const rows = await $.session.messages({ last: 20 }).catch(() => [])
  if (!Array.isArray(rows)) return false
  const at = rows.map(row => row.role === 'user' && row.text.includes(lastCallNote)).lastIndexOf(true)
  return at >= 0 && rows.slice(at + 1).some(row => row.role === 'assistant')
}

// Counts a main request that carries the note; true once Claude has had its steps or its minutes to save.
async function isSaveTimeUp($: EngineInterface): Promise<boolean> {
  const nowMs = await $.clock.now()
  if (saveSteps === 0) saveStartMs = nowMs
  saveSteps++
  return saveSteps > SAVE_STEPS_MAX || nowMs - saveStartMs > SAVE_MS_MAX
}

// The prompt that carried an idle Ring's note was refused: nothing read it, so nothing is asked.
async function abandonRing($: EngineInterface): Promise<void> {
  lastCallToAsk = undefined
  endRing()
  await helper($, ['rm', `${lastCallDir}/${sessionId}.json`])
}

// The note for Claude, the marker for the question, the subagents' note.
async function deliverLastCall($: EngineInterface, near: SessionRateLimit | undefined, isRing: boolean, onRefused: () => Promise<void>, isInHook = false): Promise<void> {
  const note = noteFor(mainModel, isRing)
  lastCallNote = note
  const isIdle = !isTurnRunning // no turn reads an appended row: the note goes out as a prompt, after the marker is set
  const transcriptPath = await $.session.info().then(info => info.transcriptPath, () => '')
  const arm = async () => {
    if (isRing && ringState !== 'pending') return // the Ring ended before its note entered the turn
    isLastCallRead = false
    saveSteps = 0
    if (!near?.resetsAt) return
    lastCallToAsk = { sessionId, cwd, transcriptPath, kind: near.kind, percentUsed: near.percentUsed, resetsAt: near.resetsAt, notedAt: Date.now(), model: mainModel ?? '', choice: 'ask', isRing }
    await writeLastCall($, lastCallToAsk)
  }
  if (isIdle) {
    await arm()
    if (near?.resetsAt) ringPrompt = note
    await submitOwn($, note, undefined, true)
  } else {
    // In your name, as Last call is your setting. Armed once the prompt has entered the turn: until then no request
    // carries the note. From the step hook the send waits for the tick.
    isLastCallUnentered = true
    await sendUserWords($, note, {
      isInHook,
      isSteer: false,
      onRefused: async () => {
        isLastCallUnentered = false
        await onRefused()
      },
      onEntered: async () => {
        isLastCallUnentered = false
        await arm()
      },
    })
  }
  for (const agent of await runningAgents($)) {
    await $.session.send({ to: { agentId: agent.id }, text: isRing ? RING_SUBAGENT_NOTE : SUBAGENT_NOTE }).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  }
}

// Stop lets the turn's running step land, a foreground subagent's included; work in the background waits for Play.
// An agent not seen spawning (started before a reload) counts as background, unless a foreground spawn has not returned.
function isBackgroundStep(agentId: string | undefined): boolean {
  if (agentId === undefined) return false
  if (!isTurnRunning || backgroundAgents.has(agentId)) return true
  return !foregroundAgents.has(agentId) && pendingForegroundSpawns === 0
}

// The state can change while an agent waits, so it goes on only once neither Stop nor a hold applies to it.
async function holdAgent($: EngineInterface, agentId: string, signal: AbortSignal): Promise<void> {
  while (paths && !signal.aborted) {
    await flagLock // a state change under way has not put its file in place yet
    const isStopped = flag === 'stop' && isBackgroundStep(agentId)
    if (!isStopped && !(await isHeld($))) return
    const where = isStopped ? 'before the next request of a background agent' : 'before the next request'
    const waitedMs = await holdWhileHeld($, signal, where, Infinity, isStopped ? paths.stopped : paths.held)
    const stillApplies = isStopped ? flag === 'stop' : paths !== undefined && (await isHeld($))
    if (waitedMs < FAILED_AT_ONCE_MS && stillApplies) return // the wait failed at once (no helper, no file): no spinning
  }
}

async function runningAgents($: EngineInterface) {
  return (await $.agent.list().catch(() => [])).filter(agent => agent.status === 'running')
}

async function isAgentRunning($: EngineInterface): Promise<boolean> {
  return (await runningAgents($)).length > 0
}

// A turn whose readings stay inside one whole point raises no measure: each main step reads them (a free call).
async function lastCallAtStep($: EngineInterface): Promise<void> {
  const usage = await $.session.usage().catch(() => undefined)
  if (!paths || !usage) return
  await learnFromReading($, usage.rateLimits)
  await sendLastCall($, usage.rateLimits, true)
}

// This session's spending each time the 5-hour reading moved, in this window, so what a point costs is known.
async function learnPointCost($: EngineInterface, limits: readonly SessionRateLimit[]): Promise<void> {
  const window = limits.find(limit => limit.kind === 'five_hour')
  if (!window?.resetsAt) return
  const nowMs = await $.clock.now()
  const seen = fiveHourSeen
  if (seen?.resetsAt !== window.resetsAt) {
    fiveHourChanges = []
    soloSpans = []
    fiveHourSeen = { percent: window.percentUsed, resetsAt: window.resetsAt, atMs: nowMs, cost: sessionCost }
    return
  }
  if (window.percentUsed <= seen.percent) return
  // Before the await: a step and a measure that both read this move must not count it twice.
  fiveHourSeen = { percent: window.percentUsed, resetsAt: window.resetsAt, atMs: nowMs, cost: sessionCost }
  fiveHourChanges = [...fiveHourChanges, { percent: window.percentUsed, cost: sessionCost }].slice(-RATE_CHANGES_KEPT)
  const span = { points: window.percentUsed - seen.percent, cost: sessionCost - seen.cost }
  if (span.cost > 0 && !(await hasOtherSessionLogged($, seen.atMs))) soloSpans = [...soloSpans, span].slice(-(RATE_CHANGES_KEPT - 1))
}

// A session logs a reading each time its own moves, so one that spends shows up in usage.jsonl. Only the log's tail is
// read: it grows for good, and a whole read is refused past 4 MiB. A span older than the tail counts as shared.
async function hasOtherSessionLogged($: EngineInterface, sinceMs: number): Promise<boolean> {
  const path = `${paths!.dir}/usage.jsonl`
  const size = (await $.fs.stat(path).catch(() => undefined))?.size ?? 0
  const offset = Math.max(0, size - USAGE_TAIL_BYTES)
  const tail = size > 0 ? await $.fs.read(path, { offset, length: USAGE_TAIL_BYTES }).catch(() => '') : ''
  for (const line of tail.trimEnd().split('\n').reverse()) {
    try {
      const row = JSON.parse(line) as { at?: number; sessionId?: string }
      if (typeof row.at !== 'number' || row.at <= sinceMs) return false
      if (row.sessionId !== sessionId) return true
    } catch {
      // the line the tail cuts, or one cut by a concurrent append
    }
  }
  return offset > 0
}

// What a point costs, from the moves only this session spent (two points at least, as one is read a request late at
// each end); with fewer, from the last few moves, which other sessions may inflate.
function pointsPerCost(): number | undefined {
  const solo = soloSpans.reduce((sum, span) => ({ points: sum.points + span.points, cost: sum.cost + span.cost }), { points: 0, cost: 0 })
  if (solo.points >= SOLO_POINTS_MIN && solo.cost > 0) return solo.points / solo.cost
  const first = fiveHourChanges[0]
  const last = fiveHourChanges.at(-1)
  // No request of this session in the span: the points were moved elsewhere, which says nothing about its requests.
  if (!first || !last || last.percent <= first.percent || last.cost <= first.cost) return undefined
  return (last.percent - first.percent) / (last.cost - first.cost)
}

// Points a save would spend: six main requests the size of the last, and what running agents send to stop.
function savePoints(): number | undefined {
  const perCost = pointsPerCost()
  if (perCost === undefined) return undefined
  const agentsCost = [...agentCosts.values()].reduce((sum, cost) => sum + cost, 0)
  return perCost * (SAVE_REQUESTS_NEEDED * lastMainCost + AGENT_REQUESTS_TO_STOP * agentsCost)
}

// At the set percentage, or earlier when the room the reading may still leave is less than a save would spend.
function isFiveHourDue(percent: number): boolean {
  if (percent >= lastCallPercent) return true
  if (percent < lastCallPercent - EARLY_POINTS_MAX) return false
  const points = savePoints()
  return points !== undefined && 100 - percent - readingStep < points
}

// Both windows count the same usage, so their points move in a fixed ratio, measured between weekly crossings.
async function learnFromReading($: EngineInterface, limits: readonly SessionRateLimit[]): Promise<void> {
  await learnPointCost($, limits)
  const now = readingOf(limits)
  if (!now) return
  if (!Number.isInteger(now.fiveHour) || !Number.isInteger(now.weekly)) readingStep = 0.1
  const prev = lastReading
  lastReading = now
  if (!isTightEdge(prev, now, readingStep)) return
  if (prev!.weekly < lastCallPercent && now.weekly >= lastCallPercent) {
    weeklyEdge = now
    await $.fs.write(`${paths!.dir}/${EDGE_FILE}`, JSON.stringify(now)).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  }
  if (!firstCrossing || !isSameWindows(firstCrossing, now)) {
    firstCrossing = now
    return
  }
  const span = now.weekly - firstCrossing.weekly
  if (span < RATIO_MIN_SPAN - 1e-9 || (ratio?.week === now.weeklyResetsAt && span < ratio.span)) return
  ratio = { k: ratioBetween(firstCrossing, now, readingStep), span, week: now.weeklyResetsAt }
  await $.store.set(RATIO_KEY, ratio)
}

function readingOf(limits: readonly SessionRateLimit[]): Reading | undefined {
  const fiveHour = limits.find(window => window.kind === 'five_hour')
  const weekly = limits.find(window => window.kind === 'seven_day')
  if (!fiveHour?.resetsAt || !weekly?.resetsAt) return undefined
  return { fiveHour: fiveHour.percentUsed, weekly: weekly.percentUsed, fiveHourResetsAt: fiveHour.resetsAt, weeklyResetsAt: weekly.resetsAt }
}

function asRatio(value: unknown): Ratio | undefined {
  const stored = value as Partial<Ratio> | undefined
  const isRatio = typeof stored?.k === 'number' && typeof stored.span === 'number' && typeof stored.week === 'string'
  return isRatio ? (stored as Ratio) : undefined
}

// Whole-number readings wait from the weekly crossing; this session's own, or one another session saw.
async function isWeeklyNear($: EngineInterface, limits: readonly SessionRateLimit[]): Promise<boolean> {
  const now = readingOf(limits)
  const weekly = limits.find(window => window.kind === 'seven_day')
  if (!now) return weekly !== undefined && weekly.percentUsed >= lastCallPercent
  if (readingStep < 1) return now.weekly >= weeklyPercent(lastCallPercent, ratio && 1 / ratio.k, readingStep)
  if (now.weekly < lastCallPercent) return false
  if (weeklyEdge?.weeklyResetsAt !== now.weeklyResetsAt) weeklyEdge = await readEdge($)
  return isWeeklyDue(now, lastCallPercent, weeklyEdge, ratio?.k)
}

async function readEdge($: EngineInterface): Promise<Reading | undefined> {
  try {
    const edge = JSON.parse(await $.fs.read(`${paths!.dir}/${EDGE_FILE}`)) as Reading
    return typeof edge.fiveHour === 'number' && typeof edge.weeklyResetsAt === 'string' ? edge : undefined
  } catch {
    return undefined
  }
}

async function writeLastCall($: EngineInterface, marker: LastCall): Promise<void> {
  await $.fs.write(`${lastCallDir}/${marker.sessionId}.json`, JSON.stringify(marker))
}

// A path as Claude wrote it, made absolute: `~` is the home folder, a relative path is the session's folder.
function resolvePath(path: string | undefined, base: string): string | undefined {
  if (path === undefined || /^(\/|[A-Za-z]:[\\/])/.test(path)) return path
  return /^~[\\/]/.test(path) ? `${homeDir}${path.slice(1)}` : `${base}/${path.replace(/^\.[\\/]/, '')}`
}

// Asked once the main turn has ended; Goon reads the answer. Dismissed, or no one to ask: Leave it.
async function askLastCall($: EngineInterface, marker: LastCall, isRing = false): Promise<void> {
  const resetsAtMs = Date.parse(marker.resetsAt)
  const reply = await $.session.messages({ last: 1 }).catch(() => [])
  const said = Array.isArray(reply) ? (reply[0]?.text ?? '') : ''
  const named = resolvePath(pathOnLastLine(said), marker.cwd)
  const progressPath = named && (await $.fs.exists(named)) ? named : undefined
  const lastEndMs = lastRequestEndByLoop.get('main') ?? Date.now()
  const isCacheWarm = resetsAtMs + RESUME_AFTER_RESET_MS < lastEndMs + cacheTtlS * 1000
  const question = lastCallQuestion(marker.kind, resetsAtMs, Date.now(), zoneName(), progressPath !== undefined)
  ownQuestions.add(question)
  const answer = await $.ui.ask(question, { options: lastCallOptions(isCacheWarm, contextTokens), header: 'Last call' }).catch(() => LEAVE_IT)
  const answered: LastCall = { ...marker, choice: choiceOf(answer), answeredAt: Date.now(), isCacheWarm, ...(progressPath ? { progressPath } : {}) }
  await writeLastCall($, answered)
  if (answered.choice === 'leave') void offerContinuePrompt($, answered).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  if (!isRing || ringState !== 'asking') return // a new turn since: the Ring is over
  ringMarker = answered
  ringState = answered.choice === 'leave' ? 'saved' : 'continuing'
  if (paths) await refresh($)
}

// The clipboard of a remote surface (the VS Code panel over SSH) may not take it: the file always does.
async function offerContinuePrompt($: EngineInterface, marker: LastCall): Promise<void> {
  const prompt = continuePrompt(marker.sessionId, marker.transcriptPath, marker.progressPath)
  const file = `${lastCallDir}/${marker.sessionId}.prompt.md`
  await $.fs.write(file, `${prompt}\n`)
  const copied = await Promise.resolve()
    .then(() => $.ui.copy({ text: prompt }))
    .catch(() => ({ isCopied: false }))
  const where = copied.isCopied ? `is on your clipboard and in ${file}` : `is in ${file}`
  $.ui.toast(`Left as it is. A prompt to go on in a new session ${where}; with Goon, /goon continue there fills it in.`)
}

// Without a hold there is nothing to wait for: the note joins the conversation and is read at the next request.
async function sendLiveNote($: EngineInterface, note: string): Promise<NoteOutcome> {
  resetDraft()
  const text = `${NOTE_HEADER_LIVE}\n${note}`
  await sendUserWords($, text, { onRefused: () => keepRefused($, text) })
  $.ui.toast('Note handed to Claude Code. Claude reads it at its next step.')
  await refresh($)
  return 'live'
}

// An O_APPEND write under the notes lock, so a claim or a `timelordctl note` in between loses nothing.
async function addNote($: EngineInterface, text: string): Promise<NoteOutcome | undefined> {
  if (!paths || !text.trim()) return undefined
  if (!isTurnRunning && flag !== 'stop') return sendIdleNote($, text.trim()) // in Stop it waits for Play or your message
  const note = text.trim().replace(/\s*\n\s*/g, ' ') // one queued line per note, so each counts and discards once
  if (flag === 'play') return sendLiveNote($, note)
  const notesPath = paths.notes
  const append = notesLock.then(() => helper($, ['append', notesPath, '--', note])) // a note may start with "-"
  notesLock = append.catch(() => undefined)
  await append
  await storeNotice($, `${NOTE_EMOJI} Steer note ${NOTE_RESULT.queued}: ${note}`) // the band shows it; the transcript keeps it
  resetDraft()
  await refresh($)
  return 'queued'
}

// No running turn would ever read a queued note, so it goes out as a prompt of its own.
async function sendIdleNote($: EngineInterface, text: string): Promise<NoteOutcome> {
  resetDraft()
  const startsAtOnce = flag === 'play'
  $.ui.toast(`Claude is idle, so your note was sent as a new prompt.${startsAtOnce ? '' : ' It starts when you resume.'}`)
  await submitOwn($, text, text)
  await refresh($)
  return 'prompt'
}

// Timelord's own prompts must not be taken for a message that notes could go in front of.
// `notes` is what the band shows afterwards: a prompt Timelord sends never appears in the VS Code chat.
async function submitOwn($: EngineInterface, text: string, notes?: string, isUserWords = notes !== undefined): Promise<void> {
  ownPrompts.add(text)
  if (notes) {
    sentPrompt = notes
    await record($, `${NOTE_EMOJI} Steer note sent as a new prompt: ${notes}`)
  }
  if (commandDepth > 0) deferredPrompts.push({ text, isUserWords }) // the engine refuses a submit from inside a command.run hook
  else sendPrompt($, text, isUserWords)
}

function sendPrompt($: EngineInterface, text: string, isUserWords: boolean): void {
  void $.prompt.submit({ text, ...(isUserWords ? { asUser: true as const } : {}) }).catch(async err => {
    ownPrompts.delete(text)
    sentPrompt = null
    $.ui.toast(`Your prompt was not sent (${err}): ${text}`)
    await record($, `${NOTE_EMOJI} Prompt not sent (${err}): ${text}`)
    if (text === ringPrompt) await abandonRing($)
    if (paths) await refresh($)
  })
}

function flushPrompts($: EngineInterface): void {
  for (const { text, isUserWords } of deferredPrompts.splice(0)) sendPrompt($, text, isUserWords)
  flushSends($)
}

async function toggleNote($: EngineInterface): Promise<void> {
  isNoteOpen = !isNoteOpen
  await $.store.set(NOTE_OPEN_KEY, isNoteOpen)
  resetDraft()
  await refresh($)
  // A press leaves the focus ring on Steer, so autoFocus does not apply; a refusal only means typing starts with a click.
  if (isNoteOpen && bandRequestId) await $.ui.focus({ requestId: bandRequestId, key: NOTE_FIELD }).catch(() => undefined)
}

async function pressBell($: EngineInterface): Promise<void> {
  const said = await pressRing($, false)
  if (said) $.ui.toast(said)
}

async function toggleInfo($: EngineInterface): Promise<void> {
  showInfo = !showInfo
  await $.store.set(INFO_KEY, showInfo)
  await refresh($)
}

async function toggleKeys($: EngineInterface): Promise<void> {
  showKeys = !showKeys
  await $.store.set(KEYS_KEY, showKeys)
  await refresh($)
}

async function startFreeze($: EngineInterface, nowMs: number): Promise<boolean> {
  const safeS = freezeWindowS(clock(nowMs), openStreams > 0, streamSafeS)
  if (safeS < FREEZE_MIN_S) {
    $.ui.toast(`Freeze did not start: ${TOO_LITTLE_TO_FREEZE} Timelord holds instead.`)
    return false
  }
  const seconds = Math.min(freezeMaxS, safeS)
  thawAtMs = nowMs + seconds * 1000
  flag = 'freeze'
  flagSinceMs = nowMs
  await setHeld($, true)
  await writeState($, nowMs)
  const started = await helper($, ['freeze', '--session', sessionId, '--until', String(thawAtMs / 1000)])
  return started.exitCode === 0
}

// One state change at a time, so the hold and stop files always end up matching the state in force.
function withFlagLock<T>(work: () => Promise<T>): Promise<T> {
  const done = flagLock.then(work)
  flagLock = done.catch(() => undefined)
  return done
}

function setFlag($: EngineInterface, target: FlagId, origin: Origin): Promise<void> {
  return withFlagLock(() => applyFlag($, target, origin))
}

async function applyFlag($: EngineInterface, target: FlagId, origin: Origin): Promise<void> {
  if (!paths || target === flag) return
  const nowMs = await $.clock.now()
  const previous = flag
  flag = target // before any await, so a sweep in flight stops re-freezing
  if (target === 'play') isPendingOpen = false
  flagSinceMs = nowMs
  trackPlayTime(previous, target, nowMs)
  if (previous === 'pause') await thawTools($) // first, so a stop can end the tools
  stoppingTurnId = target === 'stop' && isTurnRunning ? mainTurnId : undefined
  if (target === 'stop') wasStoppedNow = false
  if (target === 'freeze') {
    if (!(await startFreeze($, nowMs))) await applyFlag($, 'hold', 'auto-thaw')
    return
  }
  thawAtMs = null
  // The new state's file first: an agent woken by the old one going must find it.
  const isHoldNow = target === 'hold' || target === 'pause'
  if (isHoldNow) await setHeld($, true)
  if (target === 'stop') await setStopped($, true)
  if (!isHoldNow) await setHeld($, false)
  if (target !== 'stop') await setStopped($, false)
  if (target === 'pause') await sweepTools($)
  // A hold that ended before any step waited on it leaves no one to claim the queue.
  if (target === 'play' && origin !== 'prompt' && (!isTurnRunning || activeHolds === 0)) await sendQueued($)
  await refresh($)
}

// Time outside Play is not time Claude had to save, and a Ring waiting through it is not idle.
function trackPlayTime(previous: FlagId, target: FlagId, nowMs: number): void {
  if (previous === 'play') leftPlayAtMs = nowMs
  if (target !== 'play' || leftPlayAtMs === 0) return
  saveStartMs += nowMs - leftPlayAtMs
  leftPlayAtMs = 0
  if (ringPendingSinceMs > 0) ringPendingSinceMs = nowMs
}

// The first Stop ends the turn once its running step lands; one more while it winds down stops it at once.
async function pressStop($: EngineInterface, origin: Origin): Promise<void> {
  if (flag !== 'stop') return setFlag($, 'stop', origin)
  if (isStopping()) await stopNow($)
}

function isStopping(): boolean {
  return flag === 'stop' && isTurnRunning && stoppingTurnId !== undefined && !wasStoppedNow
}

async function stopNow($: EngineInterface): Promise<void> {
  wasInterrupted = true
  wasStoppedNow = true
  void $.turn.abort({ turnId: stoppingTurnId! }).catch(err => $.ui.log(`stop failed: ${err}`))
  await refresh($)
}

// An arrow at the end of the slider stays put, so it never stops a turn at once.
async function slide($: EngineInterface, step: -1 | 1): Promise<void> {
  litArrow = step < 0 ? 'softer' : 'harder'
  litArrowUntilMs = (await $.clock.now()) + ARROW_LIT_MS
  const target = neighbour(flag, step)
  if (target !== flag) await select($, target)
  else await refresh($)
}

async function select($: EngineInterface, target: FlagId): Promise<void> {
  if (target === 'stop') return pressStop($, 'band')
  if (!CONFIRMED_FLAGS.includes(target) || target === flag) return setFlag($, target, 'band')
  const nowMs = await $.clock.now()
  if (armedFlag !== target || nowMs > armedUntilMs) {
    armedFlag = target
    armedUntilMs = nowMs + CONFIRM_MS
    const safeS = freezeWindowS(clock(nowMs), openStreams > 0, streamSafeS)
    freezeWindowSeconds = safeS < FREEZE_MIN_S ? 0 : Math.min(freezeMaxS, safeS) // 0: the second press holds instead
    return refresh($)
  }
  armedFlag = null
  armedUntilMs = 0
  await setFlag($, target, 'band')
}

// The free window ends when the first of these caches runs out.
function clock(nowMs: number) {
  const lastRequestEndedAtMs = lastRequestEndByLoop.size > 0 ? Math.min(...lastRequestEndByLoop.values()) : null
  return { nowMs, lastRequestEndedAtMs, cacheTtlS, toolEndsAtMs: [...toolEndsAtMs.values()], thawAtMs }
}

async function buildView($: EngineInterface, nowMs: number): Promise<View> {
  const window = freeWindow(flag, clock(nowMs))
  const noteLines = await readNoteLines($)
  return {
    flag, sinceMs: flagSinceMs, nowMs, windowEndsAtMs: window.endsAtMs,
    windowTotalMs: window.endsAtMs === null ? null : Math.max(1, window.endsAtMs - flagSinceMs),
    windowLabel: window.label, costText: costText(flag, contextTokens, window.label === 'prompt cache' && window.endsAtMs !== null && nowMs > window.endsAtMs, wasStoppedNow), notes: noteLines.length, noteLines, isPendingOpen: isPendingOpen && noteLines.length > 0,
    isTurnRunning, sentPrompt, armedFlag, armedUntilMs, freezeWindowS: freezeWindowSeconds, showInfo, showKeys, isNoteOpen, noteRows, noteDraft,
    litArrow: nowMs < litArrowUntilMs ? litArrow : null, ring: ringState, ringArmedUntilMs,
    holdPhase: flag !== 'hold' ? null : isTurnRunning && activeHolds === 0 ? 'draining' : 'held',
    stopPhase: flag !== 'stop' ? null : isStopping() ? 'draining' : 'stopped',
    willSendContinue: flag !== 'play' && wasInterrupted,
    sessionShort: sessionId.slice(0, 8), problem,
  } // fmt: skip
}

async function writeState($: EngineInterface, nowMs: number): Promise<void> {
  const shown = await buildView($, nowMs)
  await $.fs.write(paths!.state, JSON.stringify({ ...shown, sessionId, pid, pidStart, cwd, thawAtMs }))
}

async function refresh($: EngineInterface): Promise<void> {
  const nowMs = await $.clock.now()
  const shown = await buildView($, nowMs)
  await update($, view, () => shown)
  await $.fs.write(paths!.state, JSON.stringify({ ...shown, sessionId, pid, pidStart, cwd, thawAtMs }))
}

async function readControl($: EngineInterface): Promise<{ flag: FlagId | 'ring'; seq: string; by: string } | null> {
  if (!(await $.fs.exists(paths!.control))) return null
  try {
    return JSON.parse(await $.fs.read(paths!.control))
  } catch {
    return null
  }
}

async function tick($: EngineInterface): Promise<void> {
  if (!paths || isTicking) return
  isTicking = true
  try {
    const control = await readControl($)
    if (control && control.seq !== lastControlSeq) {
      lastControlSeq = control.seq
      if (control.flag === 'ring') {
        const said = await pressRing($, true)
        if (said) $.ui.toast(said)
      }
      else if (control.flag === 'stop') await pressStop($, 'remote')
      else if (FLAGS.some(known => known.id === control.flag)) {
        await setFlag($, control.flag, control.by === 'auto-thaw' ? 'auto-thaw' : 'remote')
      }
    }
    await sweepTools($)
    flushPrompts($)
    // Nothing holds in Play, so a note from `timelordctl note`, or one no resumed step took, would wait for ever.
    const nowMs = await $.clock.now()
    // A queue the engine refused waits, as a refused note always has, until it changes.
    if (flag === 'play' && activeHolds === 0 && nowMs - flagSinceMs >= PLAY_SETTLE_MS && (await $.fs.exists(paths.notes))) {
      if ((await $.fs.read(paths.notes)) !== refusedQueue) await sendQueued($)
    }
    if (handover && (await $.clock.now()) >= handover.untilMs) {
      const { notes } = handover
      handover = undefined
      await submitOwn($, notes, noteBody(notes))
    }
    if (ringMarker && (ringState === 'continuing' || ringState === 'saved') && Date.parse(ringMarker.resetsAt) < nowMs) endRing()
    const isPromptOnItsWay = wasInterrupted || handover !== undefined || deferredPrompts.length > 0
    if (ringState === 'pending' && flag === 'play' && !isTurnRunning && !isPromptOnItsWay && ringPendingSinceMs > 0 && nowMs - ringPendingSinceMs >= RING_IDLE_MAX_MS) {
      $.ui.toast(await endPendingNow($))
    }
    await ringReserved($, nowMs)
    if (proceedAsk && !proceedAsk.decision) await proceedByClock($, nowMs)
    // A running tick means the session is not frozen: a Freeze past its thaw time lost its helper.
    if (flag === 'freeze' && thawAtMs !== null && (await $.clock.now()) > thawAtMs + FREEZE_GRACE_MS) {
      await setFlag($, 'hold', 'auto-thaw')
    }
    await refresh($)
  } finally {
    isTicking = false
  }
}

function stateOf(id: FlagId): string {
  const { emoji, name } = flagById(id)
  return `${emoji} ${name}`
}

const NOTE_RESULT: Record<NoteOutcome, string> = {
  prompt: 'sent as a new prompt',
  live: 'handed to Claude Code; Claude reads it at its next step',
  queued: 'queued; Claude reads it when you resume',
  refused: 'not delivered',
}
const COMMAND_USAGE = 'Use /timelord play, hold, pause, freeze or stop, /timelord ring for Last call now, or /timelord steer <note>.'

// `/timelord <state>`, `/timelord ring` or `/timelord steer <note>`, in any casing; Freeze and Stop take the same second run as their buttons.
async function runCommand($: EngineInterface, args: string): Promise<string> {
  const [first = '', ...rest] = args.trim().split(/\s+/)
  const word = first.toLowerCase()
  if (!paths) return 'Timelord is not running in this session.'
  if (!word) return `Timelord is on ${stateOf(flag)}. ${COMMAND_USAGE}`
  if (word === 'steer') {
    const note = rest.join(' ')
    if (!note) return 'Write the note after the command: /timelord steer <note>.'
    const outcome = (await addNote($, note)) ?? 'refused'
    return `Steer note ${NOTE_RESULT[outcome]}: ${note}`
  }
  if (word === 'ring' && rest.length === 0) return (await pressRing($, true)) ?? ''
  const target = rest.length === 0 ? FLAGS.find(known => known.id === word) : undefined
  if (!target) return `Unknown state "${args.trim()}". ${COMMAND_USAGE}`
  if (target.id === 'stop') return runStop($)
  if (target.id === flag) return `Timelord is already on ${stateOf(target.id)}.`
  await select($, target.id)
  if (flag === target.id) return `Timelord is now on ${stateOf(target.id)}.`
  if (armedFlag !== target.id) return `${target.name} did not start. Timelord is on ${stateOf(flag)}.`
  const again = `Run /timelord ${target.id} again within ${CONFIRM_MS / 1000} s`
  if (freezeWindowSeconds === 0) return `${again} to hold: ${TOO_LITTLE_TO_FREEZE}`
  return `${again} to freeze this whole session for up to ${formatLeft(freezeWindowSeconds * 1000)}. Thaw early: timelordctl thaw ${sessionId.slice(0, 8)}`
}

async function runStop($: EngineInterface): Promise<string> {
  if (isStopping()) {
    await stopNow($)
    return `Stopped the turn now: ${STOP_NOW_TEXT}`
  }
  if (flag === 'stop') return `Timelord is already on ${stateOf('stop')}.`
  await setFlag($, 'stop', 'band')
  if (!isStopping()) return `Timelord is now on ${stateOf('stop')}.`
  return `Timelord is now on ${stateOf('stop')}: the turn ends after its running step. Run /timelord stop again to stop it now.`
}

// A prompt submitted while the command runs waits for it: the engine refuses a submit inside a command.run hook.
async function runDeferring($: EngineInterface, args: string): Promise<string> {
  commandDepth += 1
  try {
    return await runCommand($, args)
  } finally {
    commandDepth -= 1
  }
}

async function setUp($: EngineInterface, sessionCwd: string, isTerminal: boolean): Promise<void> {
  const env = await $.process.hookEnv()
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) // Windows Python reads USERPROFILE
  homeDir = home ?? ''
  const dir = (await $.env.get('TIMELORD_DIR')) ?? `${home}/.claude/timelord`
  sessionId = env.CLAUDE_CODE_SESSION_ID ?? ''
  pid = Number(env.CLAUDE_PID)
  cwd = sessionCwd
  isLogStored = isTerminal
  paths = {
    dir, state: `${dir}/sessions/${sessionId}.json`, control: `${dir}/control/${sessionId}.json`,
    held: `${dir}/held/${sessionId}`, stopped: `${dir}/stopped/${sessionId}`, asking: `${dir}/asking/${sessionId}`, notes: `${dir}/notes/${sessionId}.txt`, inflight: `${dir}/inflight/${sessionId}.json`,
    helper: `${$.plugin.root}/bin/timelordctl.py`,
  } // fmt: skip
  if (Number(await $.env.get('CLAUDE_STREAM_IDLE_TIMEOUT_MS')) >= 1_800_000) streamSafeS = RAISED_STREAM_STALL_SAFE_S
  const freezeCapS = Number(freezeMaxOption ?? (await $.env.get('TIMELORD_FREEZE_MAX_S')))
  freezeMaxS = Number.isFinite(freezeCapS) && freezeCapS > 0 ? freezeCapS : Infinity // a cap of 0 or less would thaw at once
  const lastCallAt = Number(lastCallOption ?? (await $.env.get('TIMELORD_LAST_CALL_PERCENT')) ?? LAST_CALL_PERCENT_DEFAULT)
  lastCallPercent = Number.isFinite(lastCallAt) && lastCallAt > 0 && lastCallAt <= 100 ? lastCallAt : Infinity // else off
  lastCallWindows.clear()
  for (const entry of Object.keys(asTold(await $.store.get(TOLD_KEY)))) {
    if (entry.startsWith(`${sessionId} `)) lastCallWindows.add(entry.slice(sessionId.length + 1))
  }
  proceedAsk = undefined
  isMainAtStep = false
  ownQuestions.clear()
  lastCallToAsk = undefined
  isLastCallRead = false
  isLastCallCut = false
  isNoteHandedOver = false
  saveSteps = 0
  leftPlayAtMs = 0
  sessionCost = 0
  lastMainCost = 0
  agentCosts.clear()
  fiveHourSeen = undefined
  fiveHourChanges = []
  soloSpans = []
  lastCallNote = ''
  endRing()
  lastReading = firstCrossing = weeklyEdge = undefined
  ratio = asRatio(await $.store.get(RATIO_KEY))
  lastCallDir = `${(await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`}/last-call` // shared with Goon
  ticker?.cancel()
  flag = 'play'
  thawAtMs = null
  wasInterrupted = false
  stoppingTurnId = undefined
  wasStoppedNow = false
  armedFlag = null
  armedUntilMs = 0
  litArrow = null
  litArrowUntilMs = 0
  isPendingOpen = false
  handover = undefined
  deferredPrompts.length = 0
  deferredSends.length = 0
  isLastCallUnentered = false
  sentPrompt = null
  ownPrompts.clear()
  inflightNotes = []
  queuedNotes = []
  showInfo = (await $.store.get(INFO_KEY)) === true
  showKeys = (await $.store.get(KEYS_KEY)) === true
  isNoteOpen = (await $.store.get(NOTE_OPEN_KEY)) === true // hidden until the person first opens it
  problem = null
  const found = await findPython($)
  python = found ?? PYTHONS[0]!
  if (!found) problem = NO_PYTHON
  pidStart = (await helper($, ['register', '--pid', String(pid)])).stdout.trim()
  await reportUncarriedNotes($)
  await helper($, ['resume-tools', '--session', sessionId]) // a reload or crash in Pause left nothing to thaw them
  if (await $.fs.exists(paths.control)) lastControlSeq = (await readControl($))?.seq ?? ''
  await helper($, ['rm', paths.held, paths.stopped, paths.asking]) // nothing holds at start; a question open at a reload is gone
  flagSinceMs = await $.clock.now()
  await refresh($)
  ticker = $.clock.every(TICK_MS, () => void tick($))
}

function recordCost(agentId: string | undefined, cost: number): void {
  sessionCost += cost
  if (agentId !== undefined) agentCosts.set(agentId, cost)
  else if (cost > 0) lastMainCost = cost // a request with no usage reported keeps the last size
}

function recordUsage(usage: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null) {
  if (!usage) return
  contextTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
  if (usage.ephemeral_1h_input_tokens !== undefined) {
    cacheTtlS = usage.ephemeral_1h_input_tokens > 0 ? SUBSCRIPTION_CACHE_TTL_S : API_CACHE_TTL_S
  }
}

export const register: Register = (on, options) => {
  freezeMaxOption = typeof options.freeze_max_seconds === 'number' ? options.freeze_max_seconds : undefined
  lastCallOption = typeof options.last_call_percent === 'number' ? options.last_call_percent : undefined
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await setUp($, e.cwd, e.surface === 'terminal')
    await $.command
      .register({
        name: 'timelord',
        description: 'Set the Timelord state (play, hold, pause, freeze, stop), ring for Last call, or steer Claude with a note',
        argumentHint: '[play|hold|pause|freeze|stop|ring|steer <note>]',
        immediate: true,
      })
      .catch(err => $.ui.log(`/timelord is not available: ${err}`))
    return started
  })

  on('command.run', { command: 'timelord' }, async ($, e) => ({ text: await runDeferring($, e.args), isTextDisplayOnly: true }))

  on('session.end', async ($, e, next) => {
    ticker?.cancel()
    ticker = undefined
    if (paths) {
      if (flag === 'pause') {
        flag = 'play'
        await thawTools($)
      }
      for (const send of deferredSends.splice(0)) if (send.isRequeued) await keepQueued($, send.text)
      await helper($, ['rm', paths.state, paths.held, paths.stopped, paths.asking], 2000)
      paths = undefined
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurnId = e.turnId
      isTurnRunning = true
      wasInterrupted = false
      if (ringState === 'asking' || ringState === 'continuing' || ringState === 'saved') endRing() // work went on: the Ring is over
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    flushPrompts($)
    if (e.agentId !== undefined) lastRequestEndByLoop.delete(e.agentId)
    if (e.agentId !== undefined) agentCosts.delete(e.agentId)
    if (e.agentId === undefined && e.turnId === mainTurnId) {
      isTurnRunning = false
      stoppingTurnId = undefined
      refusedQueue = undefined // an idle session sends the queue as a prompt, which the engine has not refused
      const wasUnentered = isLastCallUnentered
      // A "Go on.", a handover prompt or the queued note itself starts the next turn.
      const isCarriedOn = wasInterrupted || handover !== undefined || (isNoteHandedOver && (wasUnentered || queuedNotes.length > 0))
      const reason = isNoteHandedOver ? 'answer' : e.reason // a turn Timelord ended for the note was not stopped by you
      if (flag === 'play' && wasInterrupted) await sendQueued($) // Play came while the stopped turn was still closing
      // A loop that ends stores what still waits for it (an Esc mid-tool included, seen 11-27); an error is untested.
      if (e.reason === 'answer' || e.reason === 'aborted') await clearInflight($)
      // A turn cut by the limit itself is Goon's own case.
      const marker = lastCallToAsk
      if (e.reason === 'error') {
        lastCallToAsk = undefined
        if (ringState === 'pending') {
          endRing()
          await refresh($)
        }
      } else if (marker && (isLastCallRead || isLastCallCut || (await isNoteAnswered($)))) {
        await startQuestion($, marker)
      } else if (ringState === 'pending') {
        await settleRing($, reason, marker !== undefined, wasUnentered, isCarriedOn)
      } else if (marker && reason === 'answer' && !isCarriedOn) {
        resendLastCall(false) // an automatic call's note no request carried: Claude has not saved yet
      }
      isLastCallCut = false
      isLastCallUnentered = false
      if (e.reason === 'error' && proceedAsk) {
        // The limit came first: nothing is sent into it, and Goon's own limit path takes the session over.
        if (proceedAsk.decision) proceedAsk = undefined
        else await decideProceed($, 'limit', true)
      }
      if (proceedAsk?.decision === 'go') {
        const { near, key } = proceedAsk
        proceedAsk = undefined
        await goAhead($, near, key, false) // no turn runs now: the note goes out as a prompt and starts one
      }
      if (sentPrompt !== null && paths) {
        sentPrompt = null
        await refresh($)
      }
    }
    return next(e)
  })

  // Esc keeps its default behaviour. Only Pause reacts: its paused tools are released so Esc can end them,
  // and the session carries on as Hold.
  on('session.stop', async ($, e, next) => {
    if (isStopping()) wasInterrupted = wasStoppedNow = true // Esc did what a second Stop would: Play still sends Go on.
    if (paths && flag === 'pause') await setFlag($, 'hold', 'esc')
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const isOwn = ownPrompts.delete(e.text)
    // A message that was queued behind a cancelled step runs next: the notes go in front of it, in the same prompt.
    if (handover && !isOwn && !e.command && !AUTOMATED_ORIGINS.includes(e.origin?.kind ?? '')) {
      const { notes } = handover
      handover = undefined
      await logNotes($, notes, 'in front of your message')
      return next({ ...e, text: `${notes}\n\n${e.text}` })
    }
    // Only your own message ends a Stop; a task's or a peer's waits for Play like a note.
    if (flag !== 'stop' || isTurnRunning || e.command || AUTOMATED_ORIGINS.includes(e.origin?.kind ?? '')) return next(e)
    const notes = await claimNotes($)
    wasInterrupted = false
    await setFlag($, 'play', 'prompt')
    if (notes) await logNotes($, notes, 'in front of your message')
    return next(notes ? { ...e, text: `${notes}\n\n${e.text}` } : e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) mainModel = e.model
    const carriesLastCall = lastCallToAsk !== undefined // a note sent before this request was built is in it
    if (await isHeld($)) {
      await holdWhileHeld($, next.signal, 'before the next request')
      // After Esc the notes stay queued for the resume prompt.
      const isResumed = !next.signal.aborted && flag !== 'stop'
      const notes = isResumed ? await claimNotes($) : undefined
      if (notes && e.agentId !== undefined) {
        await sendUserWords($, notes, { isRequeued: true, isInHook: true, onRefused: () => requeueNotes($, notes) })
      } else if (notes) {
        // The request is already built and cannot take a new row: cancel it unsent, resubmit with the note.
        void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`resubmit failed: ${err}`))
        handover = { notes: handover ? `${handover.notes}\n${notes}` : notes, untilMs: (await $.clock.now()) + HANDOVER_WAIT_MS }
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
      }
    }
    if (e.agentId !== undefined) await holdAgent($, e.agentId, next.signal)
    if (e.agentId === undefined && flag === 'stop') {
      // Stop: the request is cancelled unsent, so the turn ends with nothing cut; one a task started waits for Play.
      wasInterrupted = true
      void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`stop failed: ${err}`))
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
    }
    const isNoteHeld = isLastCallUnentered || queuedNotes.length > 0
    if (e.agentId === undefined && isPanelSurface && isNoteHeld && !isNoteHandedOver) {
      // The VS Code panel keeps a plugin's prompt queued until the turn ends (seen 12-03, 6 requests went without it):
      // this request is cancelled unsent, so the queued note starts the next turn at once. Other surfaces let it in.
      isNoteHandedOver = true
      $.ui.toast(isLastCallUnentered ? LAST_CALL_HELD_TEXT : STEER_HELD_TEXT)
      void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
    }
    if (e.agentId === undefined) isLastCallRead = carriesLastCall // only now is the request sure to be sent
    if (e.agentId === undefined) isNoteHandedOver = false // the turn the note started may mark it entered only now
    if (e.agentId === undefined && isLastCallRead && ringPrompt !== undefined && lastCallToAsk) {
      // An idle Ring wrote its marker before the prompt that started this turn, and Goon drops a marker older than its turn.
      ringPrompt = undefined
      lastCallToAsk = { ...lastCallToAsk, notedAt: Date.now() }
      await writeLastCall($, lastCallToAsk)
    }
    if (e.agentId === undefined && lastCallToAsk && (isCutRequested || (isLastCallRead && (await isSaveTimeUp($))))) {
      // Cancelled unsent, as Stop does, but on Play and with no "Go on." after it: the question comes next.
      $.ui.toast(isCutRequested ? 'Ring: Claude was stopped at its step, as you asked.' : `Last call: Claude did not stop within ${SAVE_STEPS_MAX} requests or ${SAVE_MS_MAX / 60_000} minutes of the note, so Timelord ended the turn.`)
      isLastCallCut = true
      isCutRequested = false
      void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
    }
    if (e.agentId === undefined) await clearInflight($) // this request carries the notes appended so far
    if (e.agentId === undefined) {
      isMainAtStep = true
      await lastCallAtStep($)
    }
    const cut = await holdForProceed($, e, next.signal)
    if (cut) return cut
    openStreams++
    try {
      const result = yield* next(e)
      if (e.agentId === undefined) recordUsage(result.usage) // the estimate is for the main conversation's context
      recordCost(e.agentId, requestCost(result.usage))
      return result
    } finally {
      openStreams--
      lastRequestEndByLoop.set(e.agentId ?? 'main', Date.now())
    }
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'AskUserQuestion' && ownQuestions.has(e.questions[0]?.question ?? '')) return askOwn(e, next)
    const isPaused = (flag === 'pause' || flag === 'freeze') && (await isHeld($))
    const heldBeforeMs = isPaused ? await holdWhileHeld($, next.signal, `before ${e.tool}`, TOOL_HOLD_MAX_MS) : 0
    // A hold that reached the tool hook's limit must not let the tool start; the gate before the next request takes over.
    if (isPaused && !next.signal.aborted && (await isHeld($))) {
      $.ui.log(`${stateOf(flag)} outlasted the tool hook's limit: ${e.tool} was not run`)
      return { deny: 'Not run: the session was paused before this tool started. Run it again if it is still needed.' }
    }
    if (e.agentId === undefined && flag === 'stop') return { deny: STOPPED_TOOL } // a subagent's run goes on
    if (SHELL_TOOLS.includes(e.tool)) toolEndsAtMs.set(e.tool_use_id, Date.now() + ((e as { timeout?: number }).timeout ?? BASH_DEFAULT_TIMEOUT_MS))
    let ran
    try {
      ran = await next(e)
    } finally {
      toolEndsAtMs.delete(e.tool_use_id)
    }
    if (ran.deny !== undefined) return ran
    // A call that waited before it started is the step its resume released, so it takes the notes as a hold after one does.
    if (await isHeld($)) await holdWhileHeld($, next.signal, `after ${e.tool}`, TOOL_HOLD_MAX_MS - heldBeforeMs)
    else if (!isPaused) return ran
    if ((await isHeld($)) || next.signal.aborted || flag === 'stop') return ran
    const notes = await claimNotes($)
    if (!notes) return ran
    await sendUserWords($, notes, { isRequeued: true, isInHook: true, onRefused: () => requeueNotes($, notes) })
    return ran
  })

  on('agent.spawn', async ($, e, next) => {
    // Foreground: a turn waits on it, main's or a foreground agent's. A workflow's agents run while the turn goes on, and
    // the subagents of a background agent, seen or not (one started before a reload), are its work.
    const isForegroundParent = e.parentAgentId === undefined || foregroundAgents.has(e.parentAgentId)
    const isBackground = e.background || e.workflow !== undefined || !isForegroundParent
    if (!isBackground) pendingForegroundSpawns++
    let started
    try {
      started = await next(e)
    } finally {
      if (!isBackground) pendingForegroundSpawns--
    }
    if (started.deny === undefined && started.agentId) (isBackground ? backgroundAgents : foregroundAgents).add(started.agentId)
    return started
  })

  // The rate-limit windows come from the headers of responses the session gets anyway: no request of its own.
  on('session.measure', async ($, e, next) => {
    await onRateLimits($, e.rateLimits, e.changed.includes('rateLimits'))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    isPanelSurface = e.surface === 'vscode'
    const shown = await read($, view)
    if (!shown || e.props.hasSurvey) return next(e)
    const { Box, Button, Input, Progress, Text } = $.ui.resolve(e)
    bandRequestId = e.requestId
    const current = look(flagById(shown.flag), shown)
    const isWindingDown = shown.holdPhase === 'draining' || shown.stopPhase === 'draining'
    const isBlinkDim = isWindingDown && Math.floor(shown.nowMs / 1000) % 2 === 1
    const leftMs = shown.windowEndsAtMs === null ? null : shown.windowEndsAtMs - shown.nowMs
    const armed = shown.nowMs < shown.armedUntilMs ? shown.armedFlag : null
    const queueButton = (
      <Button key="pending" hotkey={QUEUE_KEY} dimColor={shown.notes === 0 || shown.isPendingOpen} onPress={() => togglePending($)}>
        {shown.notes > 0 ? QUEUE_FULL_EMOJI : QUEUE_EMPTY_EMOJI}
      </Button>
    )
    const steerButton = (
      <Button key="addnote" hotkey={NOTE_KEY} dimColor={!shown.isNoteOpen} onPress={() => toggleNote($)}>
        {NOTE_EMOJI}
      </Button>
    )
    const isRingBlinking = shown.ring === 'reserved' || shown.ring === 'pending'
    const isRingFilled = shown.ring === 'continuing' || (isRingBlinking && Math.floor(shown.nowMs / 1000) % 2 === 0)
    const ringButton = (
      <Button key="ring" hotkey={RING_KEY} dimColor={!isRingFilled} onPress={() => pressBell($)}>
        {RING_EMOJI}
      </Button>
    )
    const noteRoom = e.props.bodyColumns - shown.noteLines.length * (NOTE_ITEM_CHROME + 2)
    const noteWidths = noteShares(shown.noteLines.map(line => line.length), noteRoom)
    const gap = shown.showInfo ? 0.25 : 1 // info mode needs the room to fit every button on one row (a 670 px panel did not at 0.5)
    const keyHint = (text: string) => (shown.showKeys ? <Text dimColor>{text}</Text> : null)
    const status =
      armed === 'freeze' && shown.freezeWindowS === 0 ? (
        <Text bold>Press ❄️ again to hold: {TOO_LITTLE_TO_FREEZE}</Text>
      ) : armed === 'freeze' ? (
        <Box flexDirection="column">
          <Text bold wrap="truncate-end">Press ❄️ again to freeze this whole session for up to {formatLeft(shown.freezeWindowS * 1000)}.</Text>
          <Text bold wrap="truncate-end">Thaw early: timelordctl thaw {shown.sessionShort}</Text>
        </Box>
      ) : shown.nowMs < shown.ringArmedUntilMs ? (
        <Text bold>
          Press {RING_EMOJI} again to ring for Last call: Claude saves its work and stops, then you choose what to do at the
          reset{shown.flag === 'play' ? '' : '. It rings when Timelord is back on Play'}.
        </Text>
      ) : shown.stopPhase === 'draining' ? (
        <Text bold>Stopping after the running step. Press ⏹️ again to stop now: {STOP_NOW_TEXT}</Text>
      ) : shown.showInfo ? (
        <Box flexDirection="column">
          <Text bold wrap="truncate-end">{current.does}</Text>
          {shown.costText || shown.willSendContinue ? (
            <Text dimColor italic wrap="truncate-end">
              {shown.costText}
              {shown.willSendContinue ? `${shown.costText ? ' ' : ''}Play sends "${RESUME_PROMPT}"` : ''}
            </Text>
          ) : null}
        </Box>
      ) : null
    const controls = (
      <Box flexDirection="column" alignItems="flex-start" flexShrink={0}>
        <Box flexDirection="row" flexWrap="nowrap" gap={gap}>
          <Button key="info" plain label="ℹ️" dimColor={!shown.showInfo} onPress={() => toggleInfo($)} />
          <Button key="keys" plain label="⌨️" dimColor={!shown.showKeys} onPress={() => toggleKeys($)} />
        </Box>
        {keyHint(BAND_KEYS)}
      </Box>
    )
    const slider = (
      <Box flexDirection="row" flexWrap="wrap" justifyContent="center" gap={gap}>
        <Box key="col-softer" flexDirection="column" alignItems="center">
          <Button key="softer" plain label="◀" dimColor={shown.litArrow !== 'softer'} onPress={() => slide($, -1)} />
          {keyHint('←')}
        </Box>
        {FLAGS.map(flagItem => {
          const f = look(flagItem, shown)
          const isChosen = f.id === shown.flag
          const isFilled = isChosen && !isBlinkDim
          const chip = { color: isFilled ? f.chipText : undefined, backgroundColor: isFilled ? f.color : undefined, bold: isChosen }
          const button = shown.showInfo ? (
            <Button key={f.id} hotkey={f.key} dimColor={!isFilled} onPress={() => select($, f.id)}>
              {f.emoji}{' '}
              <Text {...chip}>{f.name}</Text>
            </Button>
          ) : (
            <Button key={f.id} hotkey={f.key} dimColor={!isFilled} onPress={() => select($, f.id)}>
              <Text {...chip}>{f.emoji}</Text>
            </Button>
          )
          return (
            <Box key={`col-${f.id}`} flexDirection="column" alignItems="center">
              {button}
              {keyHint(f.key.toUpperCase())}
            </Box>
          )
        })}
        <Box key="col-harder" flexDirection="column" alignItems="center">
          <Button key="harder" plain label="▶" dimColor={shown.litArrow !== 'harder'} onPress={() => slide($, 1)} />
          {keyHint('→')}
        </Box>
      </Box>
    )
    const steer = (
      <Box key="col-steer" flexDirection="column" alignItems="center" flexShrink={0}>
        {steerButton}
        {keyHint(NOTE_KEY.toUpperCase())}
      </Box>
    )
    const ring = (
      <Box key="col-ring" flexDirection="column" alignItems="center" flexShrink={0}>
        {ringButton}
        {keyHint(RING_KEY.toUpperCase())}
      </Box>
    )
    // One row: ℹ️ ⌨️, the slider, then Steer, the queue and the bell, with the slider as far from each end group as from
    // the other, so it sits a little left of the middle.
    const header = (
      <Box flexDirection="row" flexWrap="nowrap" justifyContent="space-between" columnGap={gap}>
        {controls}
        {slider}
        <Box flexDirection="row" flexShrink={0} gap={gap}>
          {steer}
          <Box key="col-queue" flexDirection="column" alignItems="center" flexShrink={0}>
            {queueButton}
            {keyHint(QUEUE_KEY.toUpperCase())}
          </Box>
          {ring}
        </Box>
      </Box>
    )
    const countdown =
      leftMs !== null && shown.windowTotalMs !== null ? (
        <Progress
          label={`Free window (${shown.windowLabel})`}
          value={Math.max(0, leftMs)}
          max={shown.windowTotalMs}
          valueText={`${formatLeft(leftMs)} left`}
          color={current.color}
        />
      ) : null
    // Text at the top, the countdown directly above the buttons; the note field, then the queued notes, below them.
    return (
      <Box flexDirection="column">
        {status}
        {shown.problem ? <Text color="red">{shown.problem}</Text> : null}
        {shown.sentPrompt ? (
          <Text dimColor maxLines={2}>
            Sent as a new prompt: {shown.sentPrompt}
          </Text>
        ) : null}
        {countdown}
        {header}
        {shown.isNoteOpen && e.surface !== 'terminal' && shown.noteDraft.length > noteRowChars(e.props.bodyColumns) ? (
          <Text dimColor maxLines={NOTE_MAX_ROWS}>
            {shown.noteDraft}
          </Text>
        ) : null}
        {shown.isNoteOpen ? (
          <Input
            key={NOTE_FIELD}
            placeholder={shown.flag === 'play' ? NOTE_PLACEHOLDER_LIVE : NOTE_PLACEHOLDER}
            submitLabel={e.surface === 'terminal' ? SEND_LABEL : `${HAIR_SPACE}${SEND_LABEL}${HAIR_SPACE}`}
            rows={shown.noteRows}
            onInput={value => trackDraft($, value, e.props.bodyColumns)}
            onSubmit={value => addNote($, value)}
          />
        ) : null}
        {shown.isPendingOpen ? (
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {shown.noteLines.map((line, index) => (
              <Box key={`note-${index}`} flexDirection="row" flexWrap="nowrap" gap={1} width={noteWidths[index]! + NOTE_ITEM_CHROME}>
                <Button key={`discard-${index}`} label="✕" onPress={() => discardNote($, line)} />
                <Text dimColor wrap="truncate-end">
                  {line}
                </Text>
              </Box>
            ))}
          </Box>
        ) : null}
      </Box>
    )
  })
}
