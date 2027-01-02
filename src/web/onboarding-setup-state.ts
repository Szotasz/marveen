// INSTALLER20-1229: the two facts of the first setup that nothing else on the machine shows.
//
// - agents: the wizard's last step (ready agents from marveen.io). The wizard does not open once everything is set up,
//   so a new install remembers that this step is still ahead. An install without the mark never gets the step: a
//   machine that was already in use must not see the wizard again after an update.
// - channelSkipped: the owner chose to go on without a channel. Without it a missing channel reads as unfinished setup
//   and the wizard opens on every start.
//
// One file in the store. A missing or unreadable file means neither: no extra step, and the channel counts as missing.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'

export interface SetupState {
  agents: 'pending' | 'done' | null
  channelSkipped: boolean
}

const FILE = join(STORE_DIR, '.onboarding-setup.json')

export function readSetupState(): SetupState {
  let v: { agents?: unknown; channelSkipped?: unknown } | null = null
  try { v = JSON.parse(readFileSync(FILE, 'utf-8')) } catch { /* missing or unreadable: neither fact */ }
  return {
    agents: v?.agents === 'pending' || v?.agents === 'done' ? v.agents : null,
    channelSkipped: v?.channelSkipped === true,
  }
}

export function saveSetupState(change: Partial<SetupState>): SetupState {
  const next = { ...readSetupState(), ...change }
  atomicWriteFileSync(FILE, JSON.stringify(next) + '\n', { mode: 0o600 })
  return next
}
