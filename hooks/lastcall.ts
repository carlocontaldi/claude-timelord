// Last call: the note a session gets near a usage limit (or when the user rings for it), and the question Timelord asks once Claude has stopped.

import type { SessionRateLimit } from 'claude-code'

export const LAST_CALL_PERCENT_DEFAULT = 99
export const RESUME_HERE = 'Resume here'
export const RESUME_FRESH = 'Resume in a fresh session'
export const LEAVE_IT = 'Leave it'
const WARM_HINT = ' (cache still warm: cheapest)'

const HEADER = 'Last call, a note from the user sent by Timelord: usage limit almost reached.'
const RING_HEADER = 'Last call, a note from the user sent by Timelord: the user asked you to save your work now.'
// Opus and Fable weigh a goal well; Sonnet and Haiku follow numbered steps more reliably.
const GOAL_NOTE =
  "Stop at the next safe point: finish or undo the edit in progress. Then update the task's PROGRESS.md (create it " +
  'if there is none) so that a fresh session can go on from it alone: Done, Next (rewritten, in order), Decisions ' +
  'and why, What did not work and errors met, Files that matter, Open questions; facts, not the story of the ' +
  'session, and no log. Subagents you started do not ' +
  'get this note: do not wait for them, list them under Next. End your turn with the absolute path of the file alone ' +
  'on the last line. Do not start new work.'
const STEPS_NOTE =
  'Do these steps, then stop. 1. Finish or undo the edit in progress. 2. Update PROGRESS.md (create it if missing) ' +
  'with: Done, Next, Decisions, What did not work, Files, Open questions; facts only. 3. End your reply with one line: the ' +
  'absolute path of PROGRESS.md. Start nothing else.'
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

export function choiceOf(answer: string): Choice {
  if (answer.startsWith(RESUME_HERE)) return 'here'
  return answer === RESUME_FRESH ? 'fresh' : 'leave'
}

// The last line of Claude's final reply, when it names a file: the note asks for the progress file's path there.
export function pathOnLastLine(text: string): string | undefined {
  const line = text.trim().split('\n').pop()?.trim().replace(/^[`'"*]+|[`'"*.]+$/g, '') ?? ''
  return /^(\/|[A-Za-z]:[\\/]|~[\\/])/.test(line) ? line : undefined
}
