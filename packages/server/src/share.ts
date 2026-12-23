import { isAbsolute, join, relative, resolve } from 'node:path'
import { MIN_KEY_LENGTH } from './auth.ts'
import { missingForPublic, readOrigins } from './server.ts'

/** The port `npm run share` starts the relay on. The runbook points the tunnel at this number. */
export const SHARE_PORT = 8787
/** Where the documents of a shared relay live when nobody said otherwise: this folder in the home directory. */
const DATA_FOLDER = 'dipper-data'

type Env = Readonly<Record<string, string | undefined>>

export type ShareSettings = { readonly ok: true; readonly env: Record<string, string> } | { readonly ok: false; readonly problem: string }

/**
 * The environment `npm run share` starts the relay with, or why it does not
 * start. Checked here, before the page is built, so that a missing key is
 * a sentence after a second and not after a build. The relay checks the key
 * and the sites again by itself: this is the early look, not the lock.
 *
 * `HOST`, `STATIC_DIR` and `DIPPER_PUBLIC` are set whatever `env` holds. A
 * share is the built page on this machine's own address behind a tunnel,
 * and nothing else. The key and the sites are not copied: they reach the
 * relay through the environment it inherits.
 */
export const shareSettings = (env: Env, places: { readonly home: string; readonly repo: string; readonly cwd?: string }): ShareSettings => {
  let origins: string[] | undefined
  try {
    origins = readOrigins(env.DIPPER_ORIGINS)
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) }
  }
  const missing = missingForPublic({ key: env.DIPPER_KEY, origins })
  if (missing !== null) return { ok: false, problem: missing }
  // The relay says the same at its start. Said here too, and without the key, so no build runs for nothing.
  if ((env.DIPPER_KEY ?? '').length < MIN_KEY_LENGTH) return { ok: false, problem: `DIPPER_KEY must be at least ${MIN_KEY_LENGTH} characters long` }

  const port = env.PORT || String(SHARE_PORT)
  // Not 0: the tunnel has to be told a number, so "any free port" is no use here.
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return { ok: false, problem: `PORT must be a whole number from 1 to 65535, got ${JSON.stringify(port)}` }

  const dataDir = env.DATA_DIR ? resolve(places.cwd ?? places.repo, env.DATA_DIR) : join(places.home, DATA_FOLDER)
  const fromRepo = relative(places.repo, dataDir)
  // Inside the repo, a clean-up of the working tree could delete every document, and a careless commit could publish them.
  if (fromRepo === '' || (!fromRepo.startsWith('..') && !isAbsolute(fromRepo))) {
    return { ok: false, problem: `DATA_DIR must be a folder outside the repo, got ${dataDir}. Leave it unset to use ${join(places.home, DATA_FOLDER)}` }
  }

  return {
    ok: true,
    env: {
      STATIC_DIR: join(places.repo, 'packages', 'client', 'dist'),
      HOST: '127.0.0.1',
      PORT: port,
      DATA_DIR: dataDir,
      DIPPER_PUBLIC: '1',
      // Behind a tunnel on this machine every socket comes from the tunnel, so a limit per address would be one
      // limit for all friends together. The limit on all sockets still holds.
      DIPPER_MAX_SOCKETS_PER_ADDRESS: env.DIPPER_MAX_SOCKETS_PER_ADDRESS || '0',
    },
  }
}
