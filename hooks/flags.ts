import type { FlagId } from '../types'

export type Flag = {
  id: FlagId
  name: string
  key: string
  emoji: string
  color: string
  chipText: string
  does: string
}

// Ordered by what can be lost: the states that keep everything first, Stop (which ends the turn) last.
// Reordering this list reorders the slider.
export const FLAGS: readonly Flag[] = [
  {
    id: 'play', name: 'Play', key: 'a', emoji: '▶️', color: 'green', chipText: 'black',
    does: 'Running normally.',
  },
  {
    id: 'hold', name: 'Hold', key: 's', emoji: '⏳', color: 'green', chipText: 'black',
    does: 'Finishes this step, then holds the next request.',
  },
  {
    id: 'pause', name: 'Pause', key: 'd', emoji: '⏸️', color: 'yellow', chipText: 'black',
    does: 'Pauses running tools; Claude holds its next step.',
  },
  {
    id: 'freeze', name: 'Freeze', key: 'f', emoji: '❄️', color: 'cyan', chipText: 'black',
    does: 'Freezes the whole session, panel too, then thaws into Hold.',
  },
  {
    id: 'stop', name: 'Stop', key: 'g', emoji: '⏹️', color: 'red', chipText: 'white',
    does: 'Ends the turn after the running step; press again to stop now.',
  },
] // fmt: skip

// Stop once the turn has ended.
export const STOPPED_DOES = 'Ends the turn after the running step.'

// Hold has landed once nothing is still running: its sand has run through.
export const HELD = { emoji: '⌛', color: 'yellow', chipText: 'black' } as const

// A state's own key works once the band has focus; this focuses it.
export const BAND_KEYS = 'Ctrl · X · ⇥'

export function flagById(id: FlagId): Flag {
  return FLAGS.find(flag => flag.id === id) ?? FLAGS[0]!
}

export function neighbour(id: FlagId, step: -1 | 1): FlagId {
  const index = FLAGS.findIndex(flag => flag.id === id)
  return FLAGS[Math.min(FLAGS.length - 1, Math.max(0, index + step))]!.id
}
