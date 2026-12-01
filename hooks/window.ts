import type { FlagId } from '../types'

export const STREAM_STALL_SAFE_S = 150
export const RAISED_STREAM_STALL_SAFE_S = 1000
const FREEZE_MARGIN_S = 10
export const FREEZE_MIN_S = 15

export type Clock = {
  nowMs: number
  lastRequestEndedAtMs: number | null
  cacheTtlS: number
  toolEndsAtMs: readonly number[]
  thawAtMs: number | null
}

export type Window = { endsAtMs: number | null; label: string }

/** When resuming starts to cost extra tokens, for the flag in force. */
export function freeWindow(flag: FlagId, clock: Clock): Window {
  const cacheEnd = clock.lastRequestEndedAtMs === null ? null : clock.lastRequestEndedAtMs + clock.cacheTtlS * 1000
  if (flag === 'play') return { endsAtMs: null, label: '' }
  if (flag === 'freeze') return { endsAtMs: clock.thawAtMs, label: 'auto-thaw' }
  if (flag === 'pause' && clock.toolEndsAtMs.length > 0) {
    const toolEnd = Math.min(...clock.toolEndsAtMs)
    if (cacheEnd === null || toolEnd < cacheEnd) return { endsAtMs: toolEnd, label: 'tool timeout' }
  }
  return { endsAtMs: cacheEnd, label: 'prompt cache' }
}

/** Seconds a Freeze may last before a thaw costs tokens, kept short of the limit; below FREEZE_MIN_S, do not freeze. */
export function freezeWindowS(clock: Clock, isStreaming: boolean, streamSafeS: number): number {
  const limits = [clock.cacheTtlS - (clock.lastRequestEndedAtMs === null ? 0 : (clock.nowMs - clock.lastRequestEndedAtMs) / 1000)]
  if (isStreaming) limits.push(streamSafeS)
  for (const end of clock.toolEndsAtMs) limits.push((end - clock.nowMs) / 1000)
  return Math.floor(Math.min(...limits) - FREEZE_MARGIN_S)
}

/** What resuming costs and risks for the flag in force; the token figures are estimates. */
export function costText(flag: FlagId, contextTokens: number, isCacheGone = false, isStoppedNow = false): string {
  const context = contextTokens > 0 ? `≈${Math.round(contextTokens / 1000)}k tokens` : 'the whole context'
  switch (flag) {
    case 'play':
      return ''
    case 'hold':
      return `Nothing is lost. After the cache window: ${context} written again (est.).`
    case 'stop':
      if (!isStoppedNow) return `Nothing is cut. After the cache window: ${context} written again (est.).`
      if (isCacheGone) return `Resume: +1 request, ${context} written to the cache again (est.).`
      return `Resume: +1 request, ${context} read from the cache (est.; +8% on a test reply).`
    case 'pause':
      return `Free until the tool times out (Bash: 2 min); then it moves to the background (+1 turn, est.).`
    case 'freeze':
      return 'Thaw early: timelordctl thaw <id> or kill -CONT <pid>. Free if it thaws in time.'
  }
}

const MIN_NOTE_CHARS = 8
const NOTE_SEND_CELLS = 14 // room the Send button leaves out of a field's row
export const NOTE_MAX_ROWS = 8
const NBSP = '\u00a0'

/** Characters of text that fit on one row of the note field. */
export function noteRowChars(columns: number): number {
  return Math.max(10, columns - NOTE_SEND_CELLS)
}

/** Rows the note field needs for `text` when it wraps; a surface with a one-line field ignores them. */
export function noteRowsFor(text: string, columns: number): number {
  const usable = noteRowChars(columns)
  const rows = text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / usable)), 0)
  return Math.min(NOTE_MAX_ROWS, rows)
}

// Rough widths in em of a sans-serif UI font; a Button's width cannot be set, so labels are padded to match.
export const NBSP_EM = 0.27 // one padding unit: a no-break space, about 4 px at 13 to 15 px text
const EM: Record<string, number> = { ' ': NBSP_EM, [NBSP]: NBSP_EM, S: 0.53, t: 0.35, e: 0.54, r: 0.37, p: 0.58, n: 0.58, d: 0.59, i: 0.24, g: 0.58 }
const EM_OTHER = 0.55
const EM_EMOJI = 1.25

export function emOf(text: string): number {
  return [...text].reduce((sum, char) => sum + (char.codePointAt(0)! > 0x2000 ? EM_EMOJI : (EM[char] ?? EM_OTHER)), 0)
}

/** Pads a label with no-break spaces, half before and half after, up to `targetEm`. */
export function padToEm(text: string, targetEm: number): string {
  const gap = Math.max(0, Math.round((targetEm - emOf(text)) / NBSP_EM))
  const before = Math.floor(gap / 2)
  return NBSP.repeat(before) + text + NBSP.repeat(gap - before)
}

/** Room for each note: an equal share of what is left, where a shorter note hands its spare to the others. */
export function noteShares(lengths: readonly number[], room: number): number[] {
  const shares = lengths.map(() => 0)
  let left = room
  const order = lengths.map((_, index) => index).sort((a, b) => lengths[a]! - lengths[b]!)
  order.forEach((index, turn) => {
    const share = Math.max(MIN_NOTE_CHARS, Math.floor(left / (order.length - turn)))
    shares[index] = Math.min(lengths[index]!, share)
    left -= shares[index]!
  })
  return shares
}

export function formatLeft(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
