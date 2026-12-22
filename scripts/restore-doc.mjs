// Brings a deleted document back. Run on the machine that runs the relay:
//
//   node scripts/restore-doc.mjs <id>
//
// A delete removes nothing from disk. It sets `deletedAt` in the document's
// record, and the relay then turns everyone away. This clears `deletedAt`,
// and the document opens again with the text and the title it had. The relay
// can stay running. The data folder is DATA_DIR, or ./data, as for the relay.
import { resolve } from 'node:path'
import { restoreDoc } from '../packages/server/src/store/file.ts'

const ids = process.argv.slice(2)
if (ids.length !== 1) {
  console.error('usage: node scripts/restore-doc.mjs <id>')
  console.error('<id> is what the address of the document carries after "?doc=".')
  process.exit(1)
}

const dataDir = resolve(process.env.DATA_DIR || './data')
try {
  const { restored, deletedAt, record } = restoreDoc(dataDir, ids[0], Date.now())
  const name = `${JSON.stringify(record.title ?? 'Untitled')} (${record.id})`
  if (restored) {
    console.log(`restored ${name} in ${dataDir}`)
    console.log(`it was deleted at ${new Date(deletedAt).toISOString()}. Its address opens it again, with the text and the title it had.`)
  } else {
    console.log(`${name} in ${dataDir} is not deleted. Nothing was changed.`)
  }
} catch (error) {
  console.error(`not restored: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
