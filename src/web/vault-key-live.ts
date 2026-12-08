// GROMZOVOICEPROVIDER1207 (step 5): the live wiring of the vault key server: mxd's socket, the vault, the settings
// and the owner's notice behind vault-key-server.ts. The rules live there, under test, and take these as arguments.

import { APP_TZ } from '../config.js'
import { getSettingDefinition } from '../config-registry.js'
import { notifyOwner } from '../notify.js'
import { getEffectiveSettingValue, setOverride } from '../settings-store.js'
import { mxdDashCall } from './mxd-dash.js'
import { listSecrets, setSecret } from './vault.js'
import { startVaultKeyServer } from './vault-key-server.js'

export function startLiveVaultKeyServer(): { stop: () => void } {
  return startVaultKeyServer({
    call: (request, timeoutMs) => mxdDashCall(request, { timeoutMs }),
    hasSecret: (id) => listSecrets().some((e) => e.id === id),
    secretIds: () => listSecrets().map((e) => e.id),
    setSecret,
    setting: (key) => String(getEffectiveSettingValue(key) ?? ''),
    knowsSetting: (key) => getSettingDefinition(key) !== undefined,
    setSetting: (key, value) => setOverride(key, value),
    notify: (text) => notifyOwner(text),
    now: () => new Date(),
    timeZone: APP_TZ,
  })
}
