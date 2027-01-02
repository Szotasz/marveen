// What the channel-monitor's 'hold' log line says about a parked input line:
// its kind, row count and length, never its text. 'hold' is also the branch for
// text nothing could identify, which can be a human's draft, and a secret wrapped
// over two rows of the box is not recognised by the maskSecrets patterns.
import {
  parkedChannelInput, parkedInputRowCount, parkedInputText,
  parkedMachineOriginInput, parkedScheduledTaskInput,
} from '../pane-state.js'

export type ParkedKind = 'channel' | 'scheduled-task' | 'machine' | 'unidentified'

export interface ParkedShape {
  kind: ParkedKind
  rowCount: number
  /** Length of the whitespace-collapsed text; null when the box cannot be read. */
  chars: number | null
}

export function parkedShapeForLog(pane: string): ParkedShape {
  const kind: ParkedKind = parkedChannelInput(pane) != null ? 'channel'
    : parkedScheduledTaskInput(pane) ? 'scheduled-task'
      : parkedMachineOriginInput(pane) ? 'machine'
        : 'unidentified'
  return { kind, rowCount: parkedInputRowCount(pane), chars: parkedInputText(pane)?.length ?? null }
}
