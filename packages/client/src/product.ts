/**
 * What ships is the editor alone. The comparison page and the fault lab
 * explain how Dipper works to the person building it: `npm run dev` serves
 * them, and the product build (`npm run build:client`) leaves them out. The
 * same goes for the parts of the editor page that are tools for that person:
 * the line that explains the CRDT, the "Go offline" switch, the box of facts
 * and the hints under the editor.
 *
 * A page marks what belongs to them with these two comments, each on a line
 * of its own. The build drops the marked lines, so the built editor page holds
 * no link to a page that is not there.
 */
export const LEARNING_START = '<!-- learning:start -->'
export const LEARNING_END = '<!-- learning:end -->'

/** `html` without the parts marked as learning only. Throws on a marker with no partner: a half cut page must not ship. */
export const withoutLearning = (html: string): string => {
  const kept: string[] = []
  let inside = false
  for (const line of html.split('\n')) {
    const mark = line.trim()
    if (mark === LEARNING_START) {
      if (inside) throw new Error(`${LEARNING_START} twice with no ${LEARNING_END} between`)
      inside = true
    } else if (mark === LEARNING_END) {
      if (!inside) throw new Error(`${LEARNING_END} with no ${LEARNING_START} before it`)
      inside = false
    } else if (!inside) {
      kept.push(line)
    }
  }
  if (inside) throw new Error(`${LEARNING_START} with no ${LEARNING_END} after it`)
  const out = kept.join('\n')
  // A marker that shares its line with other text was not cut. Refuse to guess.
  if (out.includes(LEARNING_START) || out.includes(LEARNING_END)) throw new Error('a learning marker must stand on a line of its own')
  return out
}
