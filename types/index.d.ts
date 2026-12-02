export type FlagId = 'play' | 'hold' | 'pause' | 'freeze' | 'stop'

// The bell: reserved outside Play, pending until the question, asking while it is open, then continuing or saved.
export type RingState = 'idle' | 'reserved' | 'pending' | 'asking' | 'continuing' | 'saved'

export type View = {
  flag: FlagId
  sinceMs: number
  nowMs: number
  windowEndsAtMs: number | null
  windowTotalMs: number | null
  windowLabel: string
  costText: string
  notes: number
  noteLines: string[]
  isPendingOpen: boolean
  noteRows: number
  noteDraft: string
  showInfo: boolean
  showKeys: boolean
  isNoteOpen: boolean
  isTurnRunning: boolean
  willSendContinue: boolean
  sentPrompt: string | null
  armedFlag: FlagId | null
  armedUntilMs: number
  litArrow: 'softer' | 'harder' | null
  ring: RingState
  ringArmedUntilMs: number
  freezeWindowS: number
  holdPhase: 'draining' | 'held' | null
  stopPhase: 'draining' | 'stopped' | null
  sessionShort: string
  problem: string | null
}

declare module 'claude-code' {
  interface PluginState {
    timelord: { view: View | null }
  }
}
