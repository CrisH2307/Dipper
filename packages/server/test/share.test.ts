import { describe, expect, it } from 'vitest'
import { MIN_KEY_LENGTH } from '../src/auth.ts'
import { SHARE_PORT, shareSettings } from '../src/share.ts'

const KEY = 'k'.repeat(MIN_KEY_LENGTH)
const SITE = 'https://mac.example.ts.net'
const where: { home: string; repo: string; cwd?: string } = { home: '/Users/someone', repo: '/Users/someone/code/dipper' }
const good = { DIPPER_KEY: KEY, DIPPER_ORIGINS: SITE }

const settings = (env: Record<string, string | undefined>, places = where) => {
  const made = shareSettings(env, places)
  if (!made.ok) throw new Error(`refused: ${made.problem}`)
  return made
}
const problem = (env: Record<string, string | undefined>, places = where): string => {
  const made = shareSettings(env, places)
  if (made.ok) throw new Error('not refused')
  return made.problem
}

describe('the settings of a shared relay', () => {
  it('serves the built page on this machine alone, on port 8787, and says that it is public', () => {
    const { env } = settings(good)
    expect(env.STATIC_DIR).toBe('/Users/someone/code/dipper/packages/client/dist')
    expect(env.HOST).toBe('127.0.0.1')
    expect(env.PORT).toBe('8787')
    expect(SHARE_PORT).toBe(8787)
    expect(env.DIPPER_PUBLIC).toBe('1')
  })

  it('keeps the documents in a folder of the home directory, outside the repo', () => {
    expect(settings(good).env.DATA_DIR).toBe('/Users/someone/dipper-data')
  })

  it('takes another folder for the documents and another port from the environment', () => {
    const { env } = settings({ ...good, DATA_DIR: '/Volumes/disk/docs', PORT: '9000' })
    expect(env.DATA_DIR).toBe('/Volumes/disk/docs')
    expect(env.PORT).toBe('9000')
  })

  it('reads a folder that is not written from the root as one below the folder it is started in', () => {
    expect(settings({ ...good, DATA_DIR: 'docs' }, { ...where, cwd: '/tmp/somewhere' }).env.DATA_DIR).toBe('/tmp/somewhere/docs')
  })

  it('never listens beyond this machine, whatever HOST says, and never switches the public rule off', () => {
    const { env } = settings({ ...good, HOST: '0.0.0.0', DIPPER_PUBLIC: '0', STATIC_DIR: '/tmp/other' })
    expect(env.HOST).toBe('127.0.0.1')
    expect(env.DIPPER_PUBLIC).toBe('1')
    expect(env.STATIC_DIR).toBe('/Users/someone/code/dipper/packages/client/dist')
  })

  it('switches the limit per address off, because behind a tunnel on this machine every friend has the same address', () => {
    expect(settings(good).env.DIPPER_MAX_SOCKETS_PER_ADDRESS).toBe('0')
  })

  it('keeps a limit per address that the environment names', () => {
    expect(settings({ ...good, DIPPER_MAX_SOCKETS_PER_ADDRESS: '5' }).env.DIPPER_MAX_SOCKETS_PER_ADDRESS).toBe('5')
  })

  it('sets nothing else: the key and the sites stay where they are, in the environment', () => {
    expect(Object.keys(settings(good).env).sort()).toEqual(['DATA_DIR', 'DIPPER_MAX_SOCKETS_PER_ADDRESS', 'DIPPER_PUBLIC', 'HOST', 'PORT', 'STATIC_DIR'])
  })
})

describe('what stops a share before anything is built', () => {
  it('is a missing key', () => {
    expect(problem({ DIPPER_ORIGINS: SITE })).toMatch(/DIPPER_KEY/)
    expect(problem({ DIPPER_KEY: '', DIPPER_ORIGINS: SITE })).toMatch(/DIPPER_KEY/)
  })

  it('is a missing list of sites', () => {
    expect(problem({ DIPPER_KEY: KEY })).toMatch(/DIPPER_ORIGINS/)
    expect(problem({ DIPPER_KEY: KEY, DIPPER_ORIGINS: ' , ' })).toMatch(/DIPPER_ORIGINS/)
  })

  it('is a list of sites with an entry that is no site', () => {
    expect(problem({ DIPPER_KEY: KEY, DIPPER_ORIGINS: 'mac.example.ts.net' })).toMatch(/is not a site/)
  })

  it('is a key that is too short, and the sentence does not show the key', () => {
    const short = 'too-short-to-be-a-key'
    expect(problem({ DIPPER_KEY: short, DIPPER_ORIGINS: SITE })).toMatch(/at least 32/)
    expect(problem({ DIPPER_KEY: short, DIPPER_ORIGINS: SITE })).not.toContain(short)
  })

  it('is a folder for the documents inside the repo', () => {
    for (const dir of ['/Users/someone/code/dipper/data', '/Users/someone/code/dipper', '/Users/someone/code/dipper/packages/../data']) {
      expect(problem({ ...good, DATA_DIR: dir }), dir).toMatch(/outside the repo/)
    }
    expect(problem({ ...good, DATA_DIR: 'data' }, { ...where, cwd: where.repo })).toMatch(/outside the repo/)
  })

  it('is not a folder beside the repo whose name only starts like it', () => {
    expect(settings({ ...good, DATA_DIR: '/Users/someone/code/dipper-data' }).env.DATA_DIR).toBe('/Users/someone/code/dipper-data')
  })

  it('is a port that is no port', () => {
    for (const port of ['abc', '70000', '-1', '8787.5', '0']) expect(problem({ ...good, PORT: port }), port).toMatch(/PORT/)
  })
})
