// Prints a link that opens one document, for one role, for some days.
// Run on the machine that holds the key:
//
//   DIPPER_KEY=... node scripts/make-link.mjs <id> [--role read|write|owner] [--days 30] [--base https://host]
//   DIPPER_KEY=... node scripts/make-link.mjs --new --role owner
//
// <id> is what the address of the document carries after "?doc=". --new
// makes an ID for a document that does not exist yet: it comes into being
// when the link is first opened. Without --role the link may write. Without
// --base the link points at DIPPER_BASE, or at http://localhost:8787.
//
// The key is read from DIPPER_KEY and from nowhere else, and is never
// printed. The link that is printed is a secret of its own: whoever has it
// has its role, until it runs out.
import { linkFor, readLinkArgs } from '../packages/server/src/link.ts'

const args = readLinkArgs(process.argv.slice(2), process.env)
if (!args.ok) {
  console.error(`no link made: ${args.problem}`)
  console.error('usage: DIPPER_KEY=... node scripts/make-link.mjs <id | --new> [--role read|write|owner] [--days 30] [--base https://host]')
  process.exit(1)
}
const key = process.env.DIPPER_KEY
if (!key) {
  console.error('no link made: DIPPER_KEY is not set. It must be the key the relay was started with.')
  process.exit(1)
}

try {
  const made = linkFor({ key, base: args.base, doc: args.doc, role: args.role, days: args.days, now: Date.now() })
  console.log(made.link)
  // On stderr, so the link alone can be piped or copied.
  console.error(`${made.role} link for document ${made.doc}, good until ${new Date(made.expires).toISOString()}`)
} catch (error) {
  console.error(`no link made: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
