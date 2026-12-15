// HOSTINGERROUTERENV1208: docker/first-boot.sh runs this once per container start, only when the compose environment
// sets MARVEEN_HOSTINGER_ROUTER_KEY. The value arrives in the environment (never on the command line), is dropped from
// this process's environment before the import, and is never printed: one line names the outcome. Always exits 0:
// a key that is not taken must not stop the container (the line says why).
//
// Usage: node dist/web/hostinger-router-env-cli.js
import { PROJECT_ROOT } from '../config.js'
import { runRouterKeyImport, ROUTER_KEY_IMPORT_LINES } from './hostinger-router-env.js'

const outcome = runRouterKeyImport(process.env, PROJECT_ROOT)
process.stdout.write(`first-boot: ${ROUTER_KEY_IMPORT_LINES[outcome]}\n`)
process.exit(0)
