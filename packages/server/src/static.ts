import { readFile, realpath } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'

/** An HTTP answer, kept apart from the socket so it can be tested without one. */
export interface StaticResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  /** Null when the answer has no body to send, as for `HEAD`. */
  readonly body: Buffer | null
}

/**
 * The kinds of file a built page holds. Anything else goes out as plain
 * bytes, which a browser downloads and never runs.
 */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
}

/**
 * Vite puts every file it names by a hash of its content under `assets/`. A
 * name there never means other content, so a browser may keep it for a year.
 * Every other file, `index.html` first, keeps its name across builds, so the
 * browser asks again each time (`no-cache` means "check first", not "do not
 * keep").
 */
const HASHED = `assets${sep}`
const ONE_YEAR = 'public, max-age=31536000, immutable'

export const plain = (status: number, text: string, headers: Readonly<Record<string, string>> = {}): StaticResponse => {
  const body = Buffer.from(`${text}\n`, 'utf8')
  return {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store', ...headers },
    body,
  }
}

const notFound = (): StaticResponse => plain(404, 'Not found')

/** Whether the method may read. Everything else is answered 405 by `notAllowed`. */
export const isRead = (method: string): boolean => method === 'GET' || method === 'HEAD'
export const notAllowed = (): StaticResponse => plain(405, 'Method not allowed', { allow: 'GET, HEAD' })

/** The answer without its body, for `HEAD`: the same headers, so the length is still the file's. */
export const forMethod = (method: string, response: StaticResponse): StaticResponse => (method === 'HEAD' ? { ...response, body: null } : response)

/**
 * The file under `staticDir` that the request target names, or null when the
 * target names none or leads out of the folder.
 *
 * The target is the text from the request line, not a parsed URL: a parser
 * would tidy `/../x` into `/x`, and a client is free to send it untidied.
 * The path is decoded once, resolved, and must then start with the folder
 * plus a separator. The separator matters: `/srv/dist-old` starts with
 * `/srv/dist` and is not inside it.
 */
export const fileFor = (staticDir: string, target: string): string | null => {
  const end = target.search(/[?#]/)
  let path: string
  try {
    path = decodeURIComponent(end === -1 ? target : target.slice(0, end))
  } catch {
    return null
  }
  if (!path.startsWith('/')) return null
  const root = resolve(staticDir)
  const file = resolve(root, path === '/' ? 'index.html' : `.${path}`)
  return file.startsWith(root + sep) ? file : null
}

/**
 * Answer a request for a file of the built page. `GET` and `HEAD` only.
 * A target that names no file, a folder, or anything outside `staticDir`
 * gets the same 404, so an answer never tells what exists outside.
 */
export const serveStatic = async (staticDir: string, method: string, target: string): Promise<StaticResponse> => {
  if (!isRead(method)) return notAllowed()
  const named = fileFor(staticDir, target)
  if (named === null) return notFound()
  try {
    // A link inside the folder may point out of it. What counts is where the bytes really are.
    const [root, file] = await Promise.all([realpath(staticDir), realpath(named)])
    if (!file.startsWith(root + sep)) return notFound()
    // Reading a folder fails, and so does a name with a zero byte in it: both end in the 404 below.
    const body = await readFile(file)
    const headers = {
      'content-type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(body.length),
      'cache-control': file.slice(root.length + 1).startsWith(HASHED) ? ONE_YEAR : 'no-cache',
      // The browser takes the type named here and does not guess another from the bytes.
      'x-content-type-options': 'nosniff',
    }
    return forMethod(method, { status: 200, headers, body })
  } catch {
    // No such file, a folder in the place of a file, a name the file system refuses, or a file that cannot be read.
    return notFound()
  }
}
