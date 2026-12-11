// Checks the commits of a pull request (BASE_SHA..HEAD_SHA) against the AGENTS.md rules.
// Run locally with: BASE_SHA=$(git merge-base origin/qa HEAD) HEAD_SHA=HEAD node scripts/pr-rules.mjs
import { execFileSync } from 'node:child_process'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const base = process.env.BASE_SHA
const head = process.env.HEAD_SHA ?? 'HEAD'
if (!base) {
  console.error('BASE_SHA is required')
  process.exit(2)
}

const OWNER_EMAIL = '119613966+CrisH2307@users.noreply.github.com'
const OWNER_NAME = 'Cris Huynh'
// GitHub signs commits made in its web interface as the committer.
const WEB_COMMITTER = 'noreply@github.com'
const DASHES = /[\u2013\u2014]/
// Commit messages carry no co-author or generated-by trailers.
const BANNED_MESSAGE = /co-authored-by|generated (with|by)/i

const problems = []
const shas = git('rev-list', '--no-merges', `${base}..${head}`).split('\n').filter(Boolean)

for (const sha of shas) {
  const [an, ae, cn, ce, ...msg] = git('show', '-s', '--format=%an%n%ae%n%cn%n%ce%n%B', sha).split('\n')
  const short = sha.slice(0, 7)
  if (an !== OWNER_NAME || ae !== OWNER_EMAIL) problems.push(`${short}: author is ${an} <${ae}>`)
  if (!(cn === OWNER_NAME && ce === OWNER_EMAIL) && ce !== WEB_COMMITTER) problems.push(`${short}: committer is ${cn} <${ce}>`)
  const message = msg.join('\n')
  if (BANNED_MESSAGE.test(message)) problems.push(`${short}: commit message has a co-author or generated-by trailer`)
  if (DASHES.test(message)) problems.push(`${short}: commit message has an em or en dash`)
}

const diff = git('diff', '--unified=0', `${base}...${head}`)
let file = ''
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ ')) file = line.slice(6)
  else if (line.startsWith('+') && DASHES.test(line)) problems.push(`${file}: adds an em or en dash: ${line.slice(1, 80)}`)
}

if (problems.length > 0) {
  console.error(`pr-rules found ${problems.length} problem(s):`)
  for (const p of problems) console.error(`- ${p}`)
  process.exit(1)
}
console.log(`pr-rules: ${shas.length} commit(s) checked, all clean`)
