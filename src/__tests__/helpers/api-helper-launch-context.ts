import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ApiHelperLaunchContext } from '../../web/api-helper-reference-access.js'

/** A fully local, explicit launch fixture; never inspects the host's user or
 * managed settings. Production captures these facts inside the launch pane.
 */
export function apiHelperLaunchContext(projectRoot: string, cwd = projectRoot): ApiHelperLaunchContext {
  mkdirSync(cwd, { recursive: true })
  return {
    projectRoot, cwd, configDir: join(cwd, '.claude-config'), env: {},
    bypassPermissions: true, disallowedTools: [], extraSettingsPaths: [], managedSettingsPaths: [],
    policySettings: [{}], cliVersion: '2.1.141', policyEngineVersion: '2.1.141',
  }
}
