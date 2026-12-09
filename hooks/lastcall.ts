// Last call: the note a session gets near a usage limit (or when the user rings for it), and the question Timelord asks once Claude has stopped.

import type { SessionRateLimit, TurnUsage } from 'claude-code'

export const LAST_CALL_PERCENT_DEFAULT = 99
export const RESUME_HERE = 'Resume here'
export const RESUME_FRESH = 'Resume in a fresh session'
export const LEAVE_IT = 'Leave it'
const WARM_HINT = ' (cache still warm: cheapest)'
export const SAVE_AND_STOP = 'Save and stop'
export const KEEP_WORKING = 'Keep working'

const HEADER = 'Last call, a note from the user sent by Timelord: usage limit almost reached.'
const RING_HEADER = 'Last call, a note from the user sent by Timelord: the user asked you to save your work now.'
// Saving takes a few requests (one write, the final answer); past either limit Timelord ends the turn for Claude.
export const SAVE_STEPS_MAX = 8
export const SAVE_MS_MAX = 5 * 60_000
const CUT = `Timelord ends this turn after ${SAVE_STEPS_MAX} more requests or ${SAVE_MS_MAX / 60_000} minutes.`
// Opus and Fable weigh a goal well; Sonnet and Haiku follow numbered steps more reliably. The last request left may be
// the next one, so it must write the file; Edit and Write refuse a file not read in this session, hence the append.
const GOAL_NOTE = [
  `Save your progress now, so the work can go on later from what you write; do not finish the task. ${CUT}`,
  "Your next tool call writes the progress file: read, check or run nothing before it. Use the task's PROGRESS.md; if " +
    "there is none, create one in the task's folder or the working directory. If it exists and you have not read it, " +
    'append a dated section with one shell command instead of reading it first.',
  'Write facts a fresh session can go on from alone: Done, Next (rewritten, in order), Decisions and why, What did not ' +
    'work, Files that matter, Open questions. Subagents and background commands still running go under Next; do not ' +
    'wait for them.',
  'Ask nothing, and do not commit or push. If you cannot write files (plan mode, a refused write), put the same ' +
    'sections in your reply.',
  "End your reply with the file's absolute path alone on the last line, as plain text: no Markdown link, no backticks.",
  'Then start nothing: if a subagent or background command reports back later, add its result to the file and end ' +
    'your turn again. Go on with Next only when the user says so.',
].join('\n')
const STEPS_NOTE = [
  `Do these steps, then stop. Do not finish the task. ${CUT}`,
  '1. Your next tool call writes PROGRESS.md, before you read or run anything else. Use the task\'s own PROGRESS.md, ' +
    "or create one in the task's folder or the working directory. If it exists and you have not read it, append a " +
    'dated section with one shell command.',
  '2. Write in it, facts only: Done, Next (in order), Decisions, What did not work, Files, Open questions. List running ' +
    'subagents and background commands under Next; do not wait for them.',
  '3. End your reply with one line: the absolute path of PROGRESS.md, as plain text, no link, no backticks.',
  'Ask nothing; do not commit or push. If you cannot write files, put the same sections in your reply. Afterwards ' +
    'start nothing until the user says to go on; if a background task reports back, add it to the file and stop.',
].join('\n')
const SUBAGENT_STOP = 'Stop now: return what you have, marked incomplete, and what is left. Start nothing new.'
export const SUBAGENT_NOTE = `Usage limit almost reached. ${SUBAGENT_STOP}`
export const RING_SUBAGENT_NOTE = `The user asked to wrap up. ${SUBAGENT_STOP}`

const LABELS: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'weekly limit', spend_limit: 'spend limit' }
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] // fmt: skip
const DAY_MS = 86_400_000

export type Choice = 'here' | 'fresh' | 'leave'

export function limitLabel(kind: string): string {
  return LABELS[kind] ?? kind.replaceAll('_', ' ')
}

export function noteFor(model: string | undefined, isRing = false): string {
  return `${isRing ? RING_HEADER : HEADER}\n${/haiku|sonnet/i.test(model ?? '') ? STEPS_NOTE : GOAL_NOTE}`
}

// The window a Ring asks about: the one closest to its limit that has a reset time to ask about.
export function fullestWindow(limits: readonly SessionRateLimit[]): SessionRateLimit | undefined {
  return limits.filter(window => window.resetsAt !== undefined).sort((a, b) => b.percentUsed - a.percentUsed)[0]
}

// Local time, as Claude Code states a reset: "at 21:30", "tomorrow at 03:00", "on Friday at 03:00", "on 15 January at 03:00".
export function resetPhrase(resetsAtMs: number, nowMs: number): string {
  const at = new Date(resetsAtMs)
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const dayOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((dayOf(at) - dayOf(new Date(nowMs))) / DAY_MS)
  if (days <= 0) return `at ${time}`
  if (days === 1) return `tomorrow at ${time}`
  if (days < 7) return `on ${WEEKDAYS[at.getDay()]} at ${time}`
  return `on ${at.getDate()} ${MONTHS[at.getMonth()]} at ${time}`
}

export function zoneName(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (zone) return zone
  } catch {
    // no Intl in this runtime: the offset below says the same
  }
  const offset = -new Date().getTimezoneOffset()
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')
  return `UTC${offset < 0 ? '-' : '+'}${hours}:${String(Math.abs(offset) % 60).padStart(2, '0')}`
}

export function lastCallQuestion(kind: string, resetsAtMs: number, nowMs: number, zone: string, hasSaved: boolean): string {
  const stopped = hasSaved ? 'Claude saved its work.' : 'Claude has stopped.'
  return `${stopped} Your ${limitLabel(kind)} resets ${resetPhrase(resetsAtMs, nowMs)} (${zone}). What then?`
}

// Asked when an automatic Last call is due; Claude is held meanwhile, and with no answer Timelord decides at `goesAtMs`.
export function proceedQuestion(kind: string, percent: number, isEarly: boolean, goesAtMs: number, resetsAtMs: number, nowMs: number, zone: string): string {
  const noAnswer = resetsAtMs <= goesAtMs
    ? `Claude keeps working once it resets ${resetPhrase(resetsAtMs, nowMs)}`
    : `Claude saves its work ${resetPhrase(goesAtMs, nowMs)}`
  const early = isEarly ? " (early: this session's requests are large)" : ''
  return `Your ${limitLabel(kind)} is at ${percent}%${early}. Claude is held until you answer; with no answer, ${noAnswer} (${zone}). Save its work and stop now?`
}

// Resuming here after the cache expired writes the whole conversation to the cache again: the label says so.
export function lastCallOptions(isCacheWarm: boolean, contextTokens: number): string[] {
  const context = contextTokens > 0 ? `≈${Math.round(contextTokens / 1000)}k tokens` : 'the whole conversation'
  const here = isCacheWarm ? RESUME_HERE + WARM_HINT : `${RESUME_HERE} (cache expired: costly, ${context} written again)`
  return [here, RESUME_FRESH, LEAVE_IT]
}

// The weekly window keeps the token room the 5-hour one keeps at `percent`: 100 - (100 - percent) x share, where share
// is weekly points per 5-hour point. Floored to the readings' step, so it never leaves less room; at most 100 - step.
export function weeklyPercent(percent: number, share: number | undefined, step: number): number {
  if (!Number.isFinite(percent) || share === undefined || !(share > 0 && share < 1)) return percent
  const floored = Math.floor((100 - (100 - percent) * share) / step + 1e-9) * step
  return Math.min(Math.max(percent, Math.round(floored * 10) / 10), 100 - step)
}

// One reading of both windows, as Last call compares them.
export type Reading = { fiveHour: number; weekly: number; fiveHourResetsAt: string; weeklyResetsAt: string }

const LAG_POINTS = 0.6 // a crossing is read one response late, at both ends: about 0.3 five-hour points each

export function isSameWindows(a: Reading, b: Reading): boolean {
  return a.fiveHourResetsAt === b.fiveHourResetsAt && a.weeklyResetsAt === b.weeklyResetsAt
}

// The weekly reading moved one step while the 5-hour one moved at most one: the weekly crossing is placed within a step.
export function isTightEdge(prev: Reading | undefined, now: Reading, step: number): boolean {
  if (!prev || !isSameWindows(prev, now)) return false
  const fiveHourMoved = now.fiveHour - prev.fiveHour
  return Math.abs(now.weekly - prev.weekly - step) < step / 2 && fiveHourMoved > -1e-9 && fiveHourMoved < step + 1e-9
}

// 5-hour points per weekly point between two weekly crossings of one 5-hour window, rounded down by a reading step.
export function ratioBetween(first: Reading, last: Reading, step: number): number {
  return (last.fiveHour - first.fiveHour - step) / (last.weekly - first.weekly)
}

// Whole-number readings: after the weekly reading reaches `percent`, wait the 5-hour points that leave the room
// `percent` leaves the 5-hour window, assuming readings round down. No crossing seen, or a 5-hour reset since: at once.
export function isWeeklyDue(now: Reading, percent: number, edge: Reading | undefined, ratio: number | undefined): boolean {
  if (now.weekly < percent) return false
  if (!edge || ratio === undefined || edge.weeklyResetsAt !== now.weeklyResetsAt) return true
  if (edge.fiveHourResetsAt !== now.fiveHourResetsAt) return true
  const wait = Math.floor((100 - percent) * (ratio - 1) - LAG_POINTS)
  return wait <= 0 || now.fiveHour >= edge.fiveHour + wait
}

// A request's share of the usage windows: tokens weighted by their API price relative to fresh input. On 12-09 the
// 5-hour window moved one point per about 0.21M of these, steadily, whoever spent them.
export function requestCost(usage: Partial<TurnUsage> | null | undefined): number {
  if (!usage) return 0
  const written = usage.cache_creation_input_tokens ?? 0
  const writtenHour = usage.ephemeral_1h_input_tokens ?? 0
  const writtenFive = usage.ephemeral_5m_input_tokens ?? written - writtenHour
  return (usage.input_tokens ?? 0) + 1.25 * writtenFive + 2 * writtenHour + 0.1 * (usage.cache_read_input_tokens ?? 0) + 5 * (usage.output_tokens ?? 0)
}

// What to send a new session to go on by hand after Leave it; Goon's `/goon continue` adds a digest of the transcript.
export function continuePrompt(sessionId: string, transcriptPath: string, progressPath: string | undefined): string {
  const first = progressPath
    ? `1. Read ${progressPath}: that session's own handoff (done, next, decisions, what did not work, open questions).`
    : '1. That session named no progress file: its last message, at the end of the transcript, may hold the progress.'
  return [
    `You are continuing the work of an earlier Claude Code session (${sessionId}), which stopped at Timelord's Last call and saved its progress.`,
    first,
    `2. Trust the code, the commits and the files on disk over it. The full transcript is ${transcriptPath}: search it only for a detail the handoff misses; do not read it whole.`,
    '3. Go on with the first item under Next. Do not redo what is listed as done.',
  ].join('\n')
}

export function choiceOf(answer: string): Choice {
  if (answer.startsWith(RESUME_HERE)) return 'here'
  return answer === RESUME_FRESH ? 'fresh' : 'leave'
}

// The path Claude named on the last line of its reply: bare, quoted or as a Markdown link. A relative or `~` path is
// returned as written, for the caller to resolve.
export function pathOnLastLine(text: string): string | undefined {
  const line = text.trim().split('\n').pop()?.trim() ?? ''
  const target = /\]\(([^)\s]+)\)/.exec(line)?.[1] ?? line
  const path = target
    .replace(/^<|>$/g, '')
    .replace(/^[`'"*]+|[`'"*.,;]+$/g, '')
    .replace(/^file:\/\//, '')
    .replace(/(#L\d+(-L?\d+)?|:\d+(:\d+)?)$/, '')
  if (/^(\/|[A-Za-z]:[\\/]|~[\\/])/.test(path)) return path
  return /^[^\s]+$/.test(path) && /[\\/]|\.md$/i.test(path) ? path : undefined
}
