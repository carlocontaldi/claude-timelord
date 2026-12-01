import { expect, test } from 'claude-code/testing'

import { FLAGS } from './flags'
import { costText, emOf, noteRowsFor, noteShares, padToEm } from './window'

test('a short note hands its spare room to the longer ones', async () => {
  expect(noteShares([10, 80, 80], 100)).toEqual([10, 45, 45])
})

test('notes that all fit keep their own length', async () => {
  expect(noteShares([12, 20], 100)).toEqual([12, 20])
})

test('every note keeps a minimum share when the room runs out', async () => {
  expect(noteShares([50, 50, 50], 6)).toEqual([8, 8, 8])
})

test('every state description, cost included, fits two rows of about 75 characters', async () => {
  const lengths = FLAGS.map(flag => flag.does.length + costText(flag.id, 45_000).length + 1)
  const stoppedNow = FLAGS.find(flag => flag.id === 'stop')!.does.length + costText('stop', 45_000, false, true).length + 1
  expect(Math.max(...lengths, stoppedNow)).toBeLessThanOrEqual(150)
})

test('a Stop that let the step land costs nothing extra; one made at once costs a request', async () => {
  expect(costText('stop', 45_000)).toBe('Nothing is cut. After the cache window: ≈45k tokens written again (est.).')
  expect(costText('stop', 45_000, false, true)).toContain('+1 request')
})

test('Stop at once says the context is written to the cache again once the cache window has passed', async () => {
  expect(costText('stop', 45_000, false, true)).toContain('read from the cache')
  expect(costText('stop', 45_000, true, true)).toBe('Resume: +1 request, ≈45k tokens written to the cache again (est.).')
})

test('padded labels land within half a space of the common width', async () => {
  const target = emOf('88 pending')
  for (const label of ['📨 Steer', '1 pending', '10 pending']) {
    expect(Math.abs(emOf(padToEm(label, target)) - target)).toBeLessThanOrEqual(0.14)
  }
})

test('the note field needs a row for each wrapped line', async () => {
  expect(noteRowsFor('short', 100)).toBe(1)
  expect(noteRowsFor('x'.repeat(200), 100)).toBe(3)
  expect(noteRowsFor('one\ntwo', 100)).toBe(2)
})
