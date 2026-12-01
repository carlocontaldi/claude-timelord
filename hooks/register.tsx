import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { FlagId, View } from '../types'
import { FLAGS, HELD, BAND_KEYS, flagById, neighbour } from './flags'
import type { Flag } from './flags'
import {
  FREEZE_MIN_S, RAISED_STREAM_STALL_SAFE_S, STREAM_STALL_SAFE_S, costText, formatLeft, freeWindow, freezeWindowS, NOTE_MAX_ROWS, emOf, noteRowsFor, noteRowChars, noteShares, padToEm,
} from './window' // fmt: skip
import {
  LAST_CALL_PERCENT_DEFAULT, LEAVE_IT, SUBAGENT_NOTE, choiceOf, isSameWindows, isTightEdge, isWeeklyDue, lastCallOptions, lastCallQuestion, limitLabel, noteFor, pathOnLastLine, ratioBetween, weeklyPercent, zoneName,
} from './lastcall' // fmt: skip
import type { Choice, Reading } from './lastcall'

type LastCall = {
  sessionId: string; cwd: string; transcriptPath: string; kind: string; percentUsed: number; resetsAt: string; notedAt: number
  model: string; choice: Choice | 'ask'; answeredAt?: number; isCacheWarm?: boolean; progressPath?: string
}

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
const SUBSCRIPTION_CACHE_TTL_S = 3600
const API_CACHE_TTL_S = 300
const NOTE_HEADER = 'Note from the user, added while this session was paused:'
const NOTE_HEADER_LIVE = 'Note from the user, sent while you were working:'
const INFO_KEY = 'showInfo'
// How long notes wait after a cancelled step for a message that was queued; none comes, they go out alone.
const HANDOVER_WAIT_MS = 1000
// A step that Play resumed claims its own notes within this; after it, the tick sends what nobody claimed.
const PLAY_SETTLE_MS = 2000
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
const NOTE_KEY = 'm'
const NOTE_FIELD = 'note'
const NOTE_LABEL = `${NOTE_EMOJI} Steer`
const ACTION_EM = emOf('88 pending') // Steer and pending are padded to it so the two buttons match
const SIDE_COMPACT_CH = 10 // both ends of the compact band keep this much, so the slider is centered in the band
const NOTE_PLACEHOLDER = 'Steer Claude: held now, delivered when you resume'
const NOTE_PLACEHOLDER_LIVE = 'Steer Claude: sent now, delivered at the next step'
const NOTE_ITEM_CHROME = 6 // cells a discard button and its gap take
const TOO_LITTLE_TO_FREEZE = 'too little free window is left to freeze safely.'
const STOPPED_TOOL = 'Not run: the user stopped the turn before this tool started. Run it again if it is still needed.'
const STOP_NOW_TEXT = 'the reply being written is cut, running commands move to the background, and resuming costs one more request.'

type Paths = { dir: string; state: string; control: string; held: string; notes: string; inflight: string; helper: string }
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
let isNoteOpen = true
let isPendingOpen = false
let noteRows = 1
let noteDraft = ''
let sentPrompt: string | null = null
let handover: { notes: string; untilMs: number } | undefined
let commandDepth = 0
let isLogStored = false
let inflightNotes: string[] = []
let refusedQueue: string | undefined // the queue as it stood when the engine last refused it
const deferredPrompts: string[] = []
const ownPrompts = new Set<string>()
let activeHolds = 0
let notesLock: Promise<unknown> = Promise.resolve()
let inflightLock: Promise<unknown> = Promise.resolve()
let toolsLock: Promise<unknown> = Promise.resolve()
let ticker: { cancel: () => void } | undefined
const toolEndsAtMs = new Map<string, number>()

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
async function holdWhileHeld($: EngineInterface, signal: AbortSignal, where: string, maxMs = Infinity): Promise<number> {
  const startedAt = await $.clock.now()
  $.ui.log(`${stateOf(flag)} ${where}`)
  activeHolds += 1
  try {
    await refresh($) // Hold turns from blinking green to yellow as soon as it lands
    while (!signal.aborted && (await isHeld($)) && (await $.clock.now()) - startedAt < maxMs) {
      const sliceStartedAt = await $.clock.now()
      const waited = await helper($, ['wait-held', '--path', paths!.held, '--seconds', String(WAIT_SLICE_S)], WAIT_TIMEOUT_MS)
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

// The row joins the main conversation, so a subagent that resumes cannot take a note meant for Claude.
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
async function markInflight($: EngineInterface, text: string): Promise<void> {
  await withInflightLock($, async () => {
    inflightNotes.push(noteBody(text))
    await $.fs.write(paths!.inflight, JSON.stringify({ pid, pidStart, notes: inflightNotes }))
  })
}

async function clearInflight($: EngineInterface): Promise<void> {
  await withInflightLock($, async () => {
    if (inflightNotes.length === 0 || !paths) return
    inflightNotes = []
    await helper($, ['rm', paths.inflight])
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
  if (!notes || (await appendToMain($, notes, true))) return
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

// Every measure is checked: one seen while idle is not flagged again for the next turn unless a whole point moves.
async function onRateLimits($: EngineInterface, limits: readonly SessionRateLimit[], hasMoved: boolean): Promise<void> {
  if (!paths) return
  await learnFromReading($, limits)
  if (isTurnRunning) await sendLastCall($, limits) // first, so the note makes the next request
  if (hasMoved) await helper($, ['append', `${paths.dir}/usage.jsonl`, '--', JSON.stringify({ at: await $.clock.now(), sessionId, limits })])
}

// Near a usage limit, any window, a working session is told to save and stop, once per window.
async function sendLastCall($: EngineInterface, limits: readonly SessionRateLimit[]): Promise<void> {
  const isNew = (window: SessionRateLimit) => window.resetsAt !== undefined && !lastCallWindows.has(`${window.kind}@${window.resetsAt}`)
  const isWeeklyDueNow = await isWeeklyNear($, limits)
  const near = limits.find(window => (window.kind === 'seven_day' ? isWeeklyDueNow : window.percentUsed >= lastCallPercent) && isNew(window))
  if (!near?.resetsAt) return
  const key = `${near.kind}@${near.resetsAt}`
  lastCallWindows.add(key) // before the await, so a measure and a step cannot both send it
  if (!(await appendToMain($, noteFor(mainModel)))) {
    lastCallWindows.delete(key) // refused: tried again at the next reading
    return
  }
  isLastCallRead = false
  for (const agent of await $.agent.list().catch(() => [])) {
    if (agent.status !== 'running') continue
    await $.session.send({ to: { agentId: agent.id }, text: SUBAGENT_NOTE }).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
  }
  const transcriptPath = await $.session.info().then(info => info.transcriptPath, () => '')
  lastCallToAsk = { sessionId, cwd, transcriptPath, kind: near.kind, percentUsed: near.percentUsed, resetsAt: near.resetsAt, notedAt: Date.now(), model: mainModel ?? '', choice: 'ask' }
  await writeLastCall($, lastCallToAsk)
  $.ui.toast(`Last call: ${limitLabel(near.kind)} at ${near.percentUsed}%. Claude is saving its work.`)
}

// A turn whose readings stay inside one whole point raises no measure: each main step reads them (a free call).
async function lastCallAtStep($: EngineInterface): Promise<void> {
  const usage = await $.session.usage().catch(() => undefined)
  if (!paths || !usage) return
  await learnFromReading($, usage.rateLimits)
  await sendLastCall($, usage.rateLimits)
}

// Both windows count the same usage, so their points move in a fixed ratio, measured between weekly crossings.
async function learnFromReading($: EngineInterface, limits: readonly SessionRateLimit[]): Promise<void> {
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

// Asked once the main turn has ended; Goon reads the answer. Dismissed, or no one to ask: Leave it.
async function askLastCall($: EngineInterface, marker: LastCall): Promise<void> {
  const resetsAtMs = Date.parse(marker.resetsAt)
  const reply = await $.session.messages({ last: 1 }).catch(() => [])
  const said = Array.isArray(reply) ? (reply[0]?.text ?? '') : ''
  const named = pathOnLastLine(said)
  const progressPath = named && (await $.fs.exists(named)) ? named : undefined
  const lastEndMs = lastRequestEndByLoop.get('main') ?? Date.now()
  const isCacheWarm = resetsAtMs + RESUME_AFTER_RESET_MS < lastEndMs + cacheTtlS * 1000
  const question = lastCallQuestion(marker.kind, resetsAtMs, Date.now(), zoneName(), progressPath !== undefined)
  const answer = await $.ui.ask(question, { options: lastCallOptions(isCacheWarm, contextTokens), header: 'Last call' }).catch(() => LEAVE_IT)
  await writeLastCall($, { ...marker, choice: choiceOf(answer), answeredAt: Date.now(), isCacheWarm, ...(progressPath ? { progressPath } : {}) })
}

// Without a hold there is nothing to wait for: the note joins the conversation and is read at the next request.
async function sendLiveNote($: EngineInterface, note: string): Promise<NoteOutcome> {
  resetDraft()
  const isSent = await appendToMain($, `${NOTE_HEADER_LIVE}\n${note}`)
  if (isSent) $.ui.toast('Note sent. Claude reads it at its next step.')
  await refresh($)
  return isSent ? 'live' : 'refused'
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
async function submitOwn($: EngineInterface, text: string, notes?: string): Promise<void> {
  ownPrompts.add(text)
  if (notes) {
    sentPrompt = notes
    await record($, `${NOTE_EMOJI} Steer note sent as a new prompt: ${notes}`)
  }
  if (commandDepth > 0) deferredPrompts.push(text) // the engine refuses a submit from inside a command.run hook
  else sendPrompt($, text)
}

function sendPrompt($: EngineInterface, text: string): void {
  void $.prompt.submit({ text }).catch(async err => {
    ownPrompts.delete(text)
    sentPrompt = null
    $.ui.toast(`Your prompt was not sent (${err}): ${text}`)
    await record($, `${NOTE_EMOJI} Prompt not sent (${err}): ${text}`)
    if (paths) await refresh($)
  })
}

function flushPrompts($: EngineInterface): void {
  for (const text of deferredPrompts.splice(0)) sendPrompt($, text)
}

async function toggleNote($: EngineInterface): Promise<void> {
  isNoteOpen = !isNoteOpen
  await $.store.set(NOTE_OPEN_KEY, isNoteOpen)
  resetDraft()
  await refresh($)
  // A press leaves the focus ring on Steer, so autoFocus does not apply; a refusal only means typing starts with a click.
  if (isNoteOpen && bandRequestId) await $.ui.focus({ requestId: bandRequestId, key: NOTE_FIELD }).catch(() => undefined)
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

async function setFlag($: EngineInterface, target: FlagId, origin: Origin): Promise<void> {
  if (!paths || target === flag) return
  const nowMs = await $.clock.now()
  const previous = flag
  flag = target // before any await, so a sweep in flight stops re-freezing
  if (target === 'play') isPendingOpen = false
  flagSinceMs = nowMs
  if (previous === 'pause') await thawTools($) // first, so a stop can end the tools
  stoppingTurnId = target === 'stop' && isTurnRunning ? mainTurnId : undefined
  if (target === 'stop') wasStoppedNow = false
  if (target === 'freeze') {
    if (!(await startFreeze($, nowMs))) await setFlag($, 'hold', 'auto-thaw')
    return
  }
  thawAtMs = null
  await setHeld($, target === 'hold' || target === 'pause')
  if (target === 'pause') await sweepTools($)
  // A hold that ended before any step waited on it leaves no one to claim the queue.
  if (target === 'play' && origin !== 'prompt' && (!isTurnRunning || activeHolds === 0)) await sendQueued($)
  await refresh($)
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
    litArrow: nowMs < litArrowUntilMs ? litArrow : null,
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

async function readControl($: EngineInterface): Promise<{ flag: FlagId; seq: string; by: string } | null> {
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
      if (control.flag === 'stop') await pressStop($, 'remote')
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
  live: 'sent; Claude reads it at its next step',
  queued: 'queued; Claude reads it when you resume',
  refused: 'not delivered',
}
const COMMAND_USAGE = 'Use /timelord play, hold, pause, freeze or stop, or /timelord steer <note>.'

// `/timelord <state>` or `/timelord steer <note>`, in any casing; Freeze and Stop take the same second run as their buttons.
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
  const dir = (await $.env.get('TIMELORD_DIR')) ?? `${home}/.claude/timelord`
  sessionId = env.CLAUDE_CODE_SESSION_ID ?? ''
  pid = Number(env.CLAUDE_PID)
  cwd = sessionCwd
  isLogStored = isTerminal
  paths = {
    dir, state: `${dir}/sessions/${sessionId}.json`, control: `${dir}/control/${sessionId}.json`,
    held: `${dir}/held/${sessionId}`, notes: `${dir}/notes/${sessionId}.txt`, inflight: `${dir}/inflight/${sessionId}.json`,
    helper: `${$.plugin.root}/bin/timelordctl.py`,
  } // fmt: skip
  if (Number(await $.env.get('CLAUDE_STREAM_IDLE_TIMEOUT_MS')) >= 1_800_000) streamSafeS = RAISED_STREAM_STALL_SAFE_S
  const freezeCapS = Number(freezeMaxOption ?? (await $.env.get('TIMELORD_FREEZE_MAX_S')))
  freezeMaxS = Number.isFinite(freezeCapS) && freezeCapS > 0 ? freezeCapS : Infinity // a cap of 0 or less would thaw at once
  const lastCallAt = Number(lastCallOption ?? (await $.env.get('TIMELORD_LAST_CALL_PERCENT')) ?? LAST_CALL_PERCENT_DEFAULT)
  lastCallPercent = Number.isFinite(lastCallAt) && lastCallAt > 0 && lastCallAt <= 100 ? lastCallAt : Infinity // else off
  lastCallWindows.clear()
  lastCallToAsk = undefined
  isLastCallRead = false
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
  sentPrompt = null
  ownPrompts.clear()
  inflightNotes = []
  showInfo = (await $.store.get(INFO_KEY)) === true
  showKeys = (await $.store.get(KEYS_KEY)) === true
  isNoteOpen = (await $.store.get(NOTE_OPEN_KEY)) !== false // shown until the person first hides it
  problem = null
  const found = await findPython($)
  python = found ?? PYTHONS[0]!
  if (!found) problem = NO_PYTHON
  pidStart = (await helper($, ['register', '--pid', String(pid)])).stdout.trim()
  await reportUncarriedNotes($)
  await helper($, ['resume-tools', '--session', sessionId]) // a reload or crash in Pause left nothing to thaw them
  if (await $.fs.exists(paths.control)) lastControlSeq = (await readControl($))?.seq ?? ''
  await setHeld($, false)
  flagSinceMs = await $.clock.now()
  await refresh($)
  ticker = $.clock.every(TICK_MS, () => void tick($))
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
        description: 'Set the Timelord state (play, hold, pause, freeze, stop) or steer Claude with a note',
        argumentHint: '[play|hold|pause|freeze|stop|steer <note>]',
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
      await helper($, ['rm', paths.state, paths.held], 2000)
      paths = undefined
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurnId = e.turnId
      isTurnRunning = true
      wasInterrupted = false
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    flushPrompts($)
    if (e.agentId !== undefined) lastRequestEndByLoop.delete(e.agentId)
    if (e.agentId === undefined && e.turnId === mainTurnId) {
      isTurnRunning = false
      stoppingTurnId = undefined
      refusedQueue = undefined // an idle session sends the queue as a prompt, which the engine has not refused
      if (flag === 'play' && wasInterrupted) await sendQueued($) // Play came while the stopped turn was still closing
      // A loop that ends stores what still waits for it (an Esc mid-tool included, seen 11-27); an error is untested.
      if (e.reason === 'answer' || e.reason === 'aborted') await clearInflight($)
      // A turn cut by the limit itself is Goon's own case. A note no request carried yet waits for the next turn.
      const marker = lastCallToAsk
      if (e.reason === 'error') lastCallToAsk = undefined
      else if (marker && isLastCallRead) {
        lastCallToAsk = undefined
        void askLastCall($, marker).catch(err => $.ui.log(`timelord: ${err}`, { to: 'debug' }))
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
        if (!(await appendToMain($, notes, true))) await requeueNotes($, notes)
      } else if (notes) {
        // The request is already built and cannot take a new row: cancel it unsent, resubmit with the note.
        void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`resubmit failed: ${err}`))
        handover = { notes: handover ? `${handover.notes}\n${notes}` : notes, untilMs: (await $.clock.now()) + HANDOVER_WAIT_MS }
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
      }
    }
    if (e.agentId === undefined && flag === 'stop') {
      // Stop: the request is cancelled unsent, so the turn ends with nothing cut; one a task started waits for Play.
      wasInterrupted = true
      void $.turn.abort({ turnId: e.turnId }).catch(err => $.ui.log(`stop failed: ${err}`))
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
    }
    if (e.agentId === undefined) isLastCallRead = carriesLastCall // only now is the request sure to be sent
    if (e.agentId === undefined) await clearInflight($) // this request carries the notes appended so far
    if (e.agentId === undefined) await lastCallAtStep($)
    openStreams++
    try {
      const result = yield* next(e)
      if (e.agentId === undefined) recordUsage(result.usage) // the estimate is for the main conversation's context
      return result
    } finally {
      openStreams--
      lastRequestEndByLoop.set(e.agentId ?? 'main', Date.now())
    }
  })

  on('tool.call', async ($, e, next) => {
    const isPaused = (flag === 'pause' || flag === 'freeze') && (await isHeld($))
    const heldBeforeMs = isPaused ? await holdWhileHeld($, next.signal, `before ${e.tool}`, TOOL_HOLD_MAX_MS) : 0
    // A hold that reached the tool hook's limit must not let the tool start; the gate before the next request takes over.
    if (isPaused && !next.signal.aborted && (await isHeld($))) {
      $.ui.log(`${stateOf(flag)} outlasted the tool hook's limit: ${e.tool} was not run`)
      return { deny: 'Not run: the session was paused before this tool started. Run it again if it is still needed.' }
    }
    if (e.agentId === undefined && flag === 'stop') return { deny: STOPPED_TOOL } // a subagent's run goes on
    if (e.tool === 'Bash' || e.tool === 'PowerShell') toolEndsAtMs.set(e.tool_use_id, Date.now() + (e.timeout ?? BASH_DEFAULT_TIMEOUT_MS))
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
    if (e.agentId !== undefined) {
      if (!(await appendToMain($, notes, true))) await requeueNotes($, notes)
      return ran
    }
    await logNotes($, notes, 'beside the tool result')
    return { ...ran, context: [...(ran.context ?? []), notes] }
  })

  // The rate-limit windows come from the headers of responses the session gets anyway: no request of its own.
  on('session.measure', async ($, e, next) => {
    await onRateLimits($, e.rateLimits, e.changed.includes('rateLimits'))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const shown = await read($, view)
    if (!shown || e.props.hasSurvey) return next(e)
    const { Box, Button, Input, Progress, Text } = $.ui.resolve(e)
    bandRequestId = e.requestId
    const current = look(flagById(shown.flag), shown)
    const isWindingDown = shown.holdPhase === 'draining' || shown.stopPhase === 'draining'
    const isBlinkDim = isWindingDown && Math.floor(shown.nowMs / 1000) % 2 === 1
    const leftMs = shown.windowEndsAtMs === null ? null : shown.windowEndsAtMs - shown.nowMs
    const armed = shown.nowMs < shown.armedUntilMs ? shown.armedFlag : null
    const pending =
      shown.notes > 0 ? (
        <Button key="pending" dimColor={shown.isPendingOpen} onPress={() => togglePending($)}>
          {shown.showInfo ? padToEm(`${shown.notes} pending`, ACTION_EM) : `${shown.notes} pending`}
        </Button>
      ) : null
    const steerButton = (
      <Button key="addnote" hotkey={NOTE_KEY} dimColor={!shown.isNoteOpen} onPress={() => toggleNote($)}>
        {shown.showInfo ? padToEm(NOTE_LABEL, ACTION_EM) : NOTE_EMOJI}
      </Button>
    )
    const noteRoom = e.props.bodyColumns - shown.noteLines.length * (NOTE_ITEM_CHROME + 2)
    const noteWidths = noteShares(shown.noteLines.map(line => line.length), noteRoom)
    const gap = shown.showInfo ? 0.5 : 1 // info mode needs the room to fit Steer on one row
    const keyHint = (text: string) => (shown.showKeys ? <Text dimColor>{text}</Text> : null)
    const status =
      armed === 'freeze' && shown.freezeWindowS === 0 ? (
        <Text bold>Press ❄️ again to hold: {TOO_LITTLE_TO_FREEZE}</Text>
      ) : armed === 'freeze' ? (
        <Text bold>
          Press ❄️ again to freeze this whole session for up to {formatLeft(shown.freezeWindowS * 1000)}. Thaw early:
          timelordctl thaw {shown.sessionShort}
        </Text>
      ) : shown.stopPhase === 'draining' ? (
        <Text bold>Stopping after the running step. Press ⏹️ again to stop now: {STOP_NOW_TEXT}</Text>
      ) : shown.showInfo ? (
        <Text maxLines={2}>
          <Text bold>{current.does}</Text>
          {shown.costText ? <Text dimColor italic> {shown.costText}</Text> : null}
          {shown.willSendContinue ? <Text dimColor italic> Play sends "{RESUME_PROMPT}"</Text> : null}
        </Text>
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
    // Info mode spreads the three groups to the band's edges, so both gaps match and Steer ends where ℹ️ begins.
    // Compact mode gives the two ends the same room, so the slider is centered in the band; pending sits left of Steer.
    const rowPending = shown.showInfo ? pending : null
    const header = shown.showInfo ? (
      <Box flexDirection="row" flexWrap="wrap" justifyContent="space-between" columnGap={gap}>
        {controls}
        {slider}
        {steer}
      </Box>
    ) : (
      <Box flexDirection="row" flexWrap="wrap" columnGap={gap}>
        <Box width={0} minWidth={SIDE_COMPACT_CH} flexGrow={1}>
          {controls}
        </Box>
        {slider}
        <Box flexDirection="row" justifyContent="flex-end" width={0} minWidth={SIDE_COMPACT_CH} flexGrow={1} columnGap={gap}>
          {pending}
          {steer}
        </Box>
      </Box>
    )
    return (
      <Box flexDirection="column">
        {header}
        {status || rowPending ? (
          <Box flexDirection="row" flexWrap="nowrap" columnGap={2}>
            <Box flexGrow={1} flexShrink={1}>
              {status}
            </Box>
            {rowPending ? <Box flexShrink={0}>{rowPending}</Box> : null}
          </Box>
        ) : null}
        {shown.problem ? <Text color="red">{shown.problem}</Text> : null}
        {shown.sentPrompt ? (
          <Text dimColor maxLines={2}>
            Sent as a new prompt: {shown.sentPrompt}
          </Text>
        ) : null}
        {leftMs !== null && shown.windowTotalMs !== null ? (
          <Progress
            label={`Free window (${shown.windowLabel})`}
            value={Math.max(0, leftMs)}
            max={shown.windowTotalMs}
            valueText={`${formatLeft(leftMs)} left`}
            color={current.color}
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
        {shown.isNoteOpen && e.surface !== 'terminal' && shown.noteDraft.length > noteRowChars(e.props.bodyColumns) ? (
          <Text dimColor maxLines={NOTE_MAX_ROWS}>
            {shown.noteDraft}
          </Text>
        ) : null}
        {shown.isNoteOpen ? (
          <Input
            key={NOTE_FIELD}
            placeholder={shown.flag === 'play' ? NOTE_PLACEHOLDER_LIVE : NOTE_PLACEHOLDER}
            submitLabel="Send"
            rows={shown.noteRows}
            onInput={value => trackDraft($, value, e.props.bodyColumns)}
            onSubmit={value => addNote($, value)}
          />
        ) : null}
      </Box>
    )
  })
}
