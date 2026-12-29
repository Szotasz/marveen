// The model an agent of the fleet runs on, for ANY agent name -- the main agent included.
//
// readAgentModel (agent-config.ts) reads agents/<name>/agent-config.json. The main agent normally has no such file
// (its model comes from .env MAIN_AGENT_MODEL or .claude/settings.json), so readAgentModel(MAIN_AGENT_ID) fell through
// to DEFAULT_AGENT_MODEL: the dashboard's model suggestion showed the distribution default as the current model of a
// main agent launched with another --model (measured on a live install 2026-11-18), advised a "change" to the model it
// already ran, and priced it at the wrong tier. The federation directory published the same wrong value.
//
// The main agent's model comes from where its launch reads it:
//   - with a custom provider (the Hostinger AI Router, or any other) the launch exports ANTHROPIC_MODEL from the main
//     agent's agent-config.json and drops --model (scripts/main-agent-custom-provider.mjs): readAgentModel is right;
//   - otherwise readConfiguredMainModel (channel-monitor.ts), the TS twin of scripts/channels.sh resolve_main_model;
//     main-model-resolution-parity.test.ts keeps the two equal. A [1m] suffix is kept, as --model gets it.
//
// Not folded into readAgentModel itself: channel-monitor.ts imports agent-config.ts, so the reverse import would close
// a cycle. Callers that can see the main agent use this; launch paths that only see sub-agents keep readAgentModel.
import { MAIN_AGENT_ID } from '../config.js'
import { readAgentCustomProvider, readAgentModel } from './agent-config.js'
import { readConfiguredMainModel } from './channel-monitor.js'

export interface FleetAgentModelDeps {
  mainAgentId: string
  mainCustomProvider: () => string | null
  main: () => string
  fromConfig: (name: string) => string
}

const LIVE_DEPS: FleetAgentModelDeps = {
  mainAgentId: MAIN_AGENT_ID,
  mainCustomProvider: () => readAgentCustomProvider(MAIN_AGENT_ID),
  main: () => readConfiguredMainModel(),
  fromConfig: (name) => readAgentModel(name),
}

export function readFleetAgentModel(name: string, deps: FleetAgentModelDeps = LIVE_DEPS): string {
  if (name === deps.mainAgentId && !deps.mainCustomProvider()) return deps.main()
  return deps.fromConfig(name)
}
