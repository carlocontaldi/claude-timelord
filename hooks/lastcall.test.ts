import { expect, test } from 'claude-code/testing'

import { choiceOf, lastCallOptions, lastCallQuestion, pathOnLastLine, resetPhrase, weeklyPercent } from './lastcall'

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
