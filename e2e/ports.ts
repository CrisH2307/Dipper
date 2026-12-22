import { RELAY_PORT } from '../packages/client/src/config.ts'

// The browser tests start a relay and pages of their own. `playwright.config.ts` picks a free port for each and
// puts it in these two variables, so the test processes it starts later read the same ports.
export const PAGES_PORT_ENV = 'DIPPER_E2E_PAGES_PORT'
export const RELAY_PORT_ENV = 'DIPPER_E2E_RELAY_PORT'

/** The port of the relay that the browser tests started. */
export const relayPort = (): number => Number(process.env[RELAY_PORT_ENV] ?? RELAY_PORT)
