import { expect, test } from 'claude-code/testing'

import { choiceOf, continuePrompt, fullestWindow, isTightEdge, isWeeklyDue, lastCallOptions, lastCallQuestion, noteFor, pathOnLastLine, proceedQuestion, ratioBetween, requestCost, resetPhrase, weeklyPercent } from './lastcall'
import type { Reading } from './lastcall'

// Local times, so the phrases hold in any time zone the tests run in.
const NOW = new Date(2027, 0, 13, 22, 10).getTime() // a Wednesday

test('a reset later today, tomorrow, this week and further away reads as Claude Code states one', async () => {
  expect(resetPhrase(new Date(2027, 0, 13, 23, 30).getTime(), NOW)).toBe('at 23:30')
  expect(resetPhrase(new Date(2027, 0, 14, 3, 0).getTime(), NOW)).toBe('tomorrow at 03:00')
  expect(resetPhrase(new Date(2027, 0, 18, 9, 5).getTime(), NOW)).toBe('on Monday at 09:05')
  expect(resetPhrase(new Date(2027, 0, 20, 9, 5).getTime(), NOW)).toBe('on 20 January at 09:05')
  expect(resetPhrase(new Date(2027, 1, 2, 0, 0).getTime(), NOW)).toBe('on 2 February at 00:00')
})

test('the question names the limit, the reset and the zone', async () => {
  const weekly = lastCallQuestion('seven_day', new Date(2027, 0, 18, 9, 5).getTime(), NOW, 'Europe/Lisbon', true)
  expect(weekly).toBe('Claude saved its work. Your weekly limit resets on Monday at 09:05 (Europe/Lisbon). What then?')
})

test('an answer maps to a choice; anything typed under Other leaves it', async () => {
  expect(['Resume here (cache still warm: cheapest)', 'Resume in a fresh session', 'Leave it', 'later'].map(choiceOf)).toEqual([
    'here',
    'fresh',
    'leave',
    'leave',
  ])
})

test('the progress file is read off the last line of the reply', async () => {
  expect(pathOnLastLine('Saved.\n`/w/tasks/PROGRESS.md`')).toBe('/w/tasks/PROGRESS.md')
  expect(pathOnLastLine('Saved.\nC:\\Users\\Ana Lima\\PROGRESS.md')).toBe('C:\\Users\\Ana Lima\\PROGRESS.md')
  expect(pathOnLastLine('Saved it in PROGRESS.md.')).toBeUndefined()
  expect(pathOnLastLine('Saved.\n[PROGRESS.md](/w/tasks/PROGRESS.md)')).toBe('/w/tasks/PROGRESS.md')
  expect(pathOnLastLine('Saved.\n[PROGRESS.md](tasks/PROGRESS.md#L3)')).toBe('tasks/PROGRESS.md')
  expect(pathOnLastLine('Saved.\n~/tasks/PROGRESS.md.')).toBe('~/tasks/PROGRESS.md')
  expect(pathOnLastLine('Saved.\nPROGRESS.md')).toBe('PROGRESS.md')
  expect(pathOnLastLine('Saved.\nfile:///w/PROGRESS.md')).toBe('/w/PROGRESS.md')
})

test('the weekly threshold leaves the room 99% leaves the 5-hour window, never less, never past the last step', async () => {
  expect(weeklyPercent(99, 0.16, 0.1)).toBe(99.8) // 6.25 windows a week: 99.84, floored
  expect(weeklyPercent(99, 0.1, 0.1)).toBe(99.9)
  expect(weeklyPercent(99, 0.02, 0.1)).toBe(99.9) // 99.98 is not a reading
  expect(weeklyPercent(99, 0.16, 1)).toBe(99) // whole-number readings
  expect(weeklyPercent(99, undefined, 0.1)).toBe(99) // not learned yet
  expect(weeklyPercent(95, 0.16, 0.1)).toBe(99.2)
})

test('resuming here after the cache expired warns about the cost', async () => {
  expect(lastCallOptions(false, 182_400)[0]).toBe('Resume here (cache expired: costly, ≈182k tokens written again)')
  expect(lastCallOptions(true, 182_400)[0]).toBe('Resume here (cache still warm: cheapest)')
})

const reading = (fiveHour: number, weekly: number, fiveHourResetsAt = 'h1', weeklyResetsAt = 'w1'): Reading => ({
  fiveHour, weekly, fiveHourResetsAt, weeklyResetsAt,
}) // fmt: skip

test('a weekly crossing counts only when the weekly reading moved one step and the 5-hour one at most one', async () => {
  expect(isTightEdge(reading(40, 98), reading(41, 99), 1)).toBe(true)
  expect(isTightEdge(reading(40, 98), reading(42, 99), 1)).toBe(false) // usage this box did not see
  expect(isTightEdge(reading(40, 97), reading(40, 99), 1)).toBe(false)
  expect(isTightEdge(reading(40, 98), reading(40, 99, 'h2'), 1)).toBe(false)
  expect(isTightEdge(undefined, reading(40, 99), 1)).toBe(false)
  expect(isTightEdge(reading(40.1, 99.5), reading(40.2, 99.6), 0.1)).toBe(true)
})

test('the ratio of the windows is a lower bound: the span between crossings less one reading step', async () => {
  expect(ratioBetween(reading(28, 5), reading(94, 16), 1)).toBe(65 / 11) // 1 December: about 5.9
})

test('the weekly Last call waits the 5-hour points that leave 1% of a 5-hour window', async () => {
  const edge = reading(40, 99)
  expect(isWeeklyDue(reading(43, 99), 99, edge, 5.9)).toBe(false) // waits floor(4.9 - 0.6) = 4 points
  expect(isWeeklyDue(reading(44, 99), 99, edge, 5.9)).toBe(true)
  expect(isWeeklyDue(reading(40, 98), 99, edge, 5.9)).toBe(false)
})

test('the weekly Last call fires at once with no crossing seen, no ratio, a 5-hour reset since, or no room to wait', async () => {
  expect(isWeeklyDue(reading(40, 99), 99, undefined, 5.9)).toBe(true)
  expect(isWeeklyDue(reading(40, 99), 99, reading(40, 99), undefined)).toBe(true)
  expect(isWeeklyDue(reading(2, 99, 'h2'), 99, reading(40, 99), 5.9)).toBe(true)
  expect(isWeeklyDue(reading(40, 99, 'h1', 'w2'), 99, reading(40, 99), 5.9)).toBe(true)
  expect(isWeeklyDue(reading(40, 99), 99, reading(40, 99), 1.5)).toBe(true)
})

test('a Ring note says the user asked, not that a limit is near', async () => {
  expect(noteFor('claude-opus-5-5', true)).toMatch(/^Last call, a note from the user sent by Timelord: the user asked you to save your work now\.\n/)
  expect(noteFor('claude-opus-5-5')).toContain('usage limit almost reached')
  expect(noteFor('claude-haiku-5-5', true)).toContain('Do these steps, then stop.')
})

test('a Ring asks about the fullest window that has a reset time', async () => {
  const windows = [
    { kind: 'five_hour', percentUsed: 40, resetsAt: 'a' },
    { kind: 'seven_day', percentUsed: 70, resetsAt: 'b' },
    { kind: 'spend_limit', percentUsed: 90 },
  ]
  expect(fullestWindow(windows)?.kind).toBe('seven_day')
  expect(fullestWindow([{ kind: 'five_hour', percentUsed: 5 }])).toBeUndefined()
  expect(fullestWindow([])).toBeUndefined()
})

test('the question before Last call says what happens with no answer, and when', async () => {
  const goes = new Date(2027, 0, 13, 23, 9).getTime()
  expect(proceedQuestion('five_hour', 99, false, goes, new Date(2027, 0, 14, 2, 0).getTime(), NOW, 'UTC')).toBe(
    'Your 5-hour limit is at 99%. Claude is held until you answer; with no answer, Claude saves its work at 23:09 (UTC). Save its work and stop now?',
  )
  expect(proceedQuestion('seven_day', 97, true, goes, new Date(2027, 0, 13, 22, 30).getTime(), NOW, 'UTC')).toBe(
    "Your weekly limit is at 97% (early: this session's requests are large). Claude is held until you answer; with no answer, Claude keeps working once it resets at 22:30 (UTC). Save its work and stop now?",
  )
})

test('the note tells Claude to write first, append unread files, name the path plainly and wait afterwards', async () => {
  for (const model of ['claude-opus-5-5', 'claude-haiku-5-5']) {
    const note = noteFor(model)
    expect(note).toContain('8 more requests or 5 minutes')
    expect(note).toMatch(/[Yy]our next tool call writes/)
    expect(note).toContain('append a')
    expect(note).toContain('no backticks')
    expect(note).toContain('do not commit or push')
  }
})

test("a request's cost weighs its tokens by their price: cache reads a tenth, writes more, output five times", async () => {
  const usage = { input_tokens: 1000, cache_read_input_tokens: 500_000, cache_creation_input_tokens: 4000, ephemeral_1h_input_tokens: 4000, output_tokens: 2000 }
  expect(requestCost(usage)).toBe(1000 + 50_000 + 8000 + 10_000)
  expect(requestCost({ cache_creation_input_tokens: 4000 })).toBe(5000) // no split given: the 5-minute price
  expect(requestCost(null)).toBe(0)
})

test('the prompt to go on by hand points at the progress file, or at the transcript when there is none', async () => {
  const named = continuePrompt('s-1', '/t/s-1.jsonl', '/w/PROGRESS.md').split('\n')
  expect(named[1]).toBe("1. Read /w/PROGRESS.md: that session's own handoff (done, next, decisions, what did not work, open questions).")
  expect(named[2]).toContain('The full transcript is /t/s-1.jsonl')
  expect(continuePrompt('s-1', '/t/s-1.jsonl', undefined)).toContain('That session named no progress file')
})
