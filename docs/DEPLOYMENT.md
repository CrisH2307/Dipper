# Dipper deployment and phone plan

This is the plan to put Dipper on the internet, so that Cris and his friends can edit one document together from
laptops and phones, the way the Google Docs phone app works. It follows `docs/SYSTEM-DESIGN.md` and does not repeat it.
The briefs, one per PR, are B13 to B23 in `docs/BRIEFS.md`, plus B6, which moves from future into this plan.
Hosting is free only, with no card on file, as Cris asked on 2026-12-14.

State read on `qa` at `0492666` and the `docs/system-design` branch at `8ef38a5`. Free plans and prices were read on the
providers' own pages on 2026-12-14. A line marked **(guess)** was not checked against a source.

## 1. Goal and scope

**In one sentence.** Cris sends a friend a link, the friend opens it on a phone or a laptop anywhere, and both edit
the same document live, even through a subway ride with no signal.

What already works and does not change: the CRDT, the relay with rooms, the op log, snapshots, the offline queue in
IndexedDB, both editors. What is missing is everything between "works on my machine" and "works for a friend":

| Gap today | Where it shows | Plan |
| --- | --- | --- |
| The relay binds `127.0.0.1` and has no auth (NFR9) | `packages/server/src/server.ts` | B6 signed links, moved from future into phase 3 |
| The page guesses the relay at `ws://<host>:8787` | `packages/client/src/config.ts` | B13: one port, the relay at `/ws` on the page's own origin |
| No health check, no way to share it, no host | nothing exists | B13, B16 (Mac), B22 and B23 (Cloudflare) |
| Dead phone sockets stay open on the relay, so a friend's caret stays after their phone sleeps | B2 out of scope | B15 |
| No limit on sockets or messages | B6 out of scope | B14 |
| The page is laid out for a laptop, undo is keys only, input from phone keyboards that compose (Vietnamese Telex, Chinese, Japanese) is untested | client | B17 to B19 |
| A page opened with no signal shows no text: only unsent ops are kept, not the document (`docs/DESIGN.md`, M6) | `offline-queue.ts` | B20 |
| Not installable, no icon, no offline app shell | client | B21 |

Out of scope for now: an App Store or Play Store app, push notifications, accounts (FR13), version history (FR12),
more than one relay. They are listed in section 6.4.

## 2. Requirements

### 2.1 Functional

| ID | Requirement | Brief |
| --- | --- | --- |
| FR14 | Open Dipper from a public `https://` address with a link, on a laptop or a phone, with nothing installed. | B13, B16, then B22 and B23 |
| FR9 | (Moved from future.) A document opens only with a link that grants it, read or write. Someone who guesses a document name gets nothing. | B6 |
| FR15 | Cris makes a link for a document with one command and sends it to a friend. | B6 (`scripts/make-link.mjs`) |
| FR16 | On a phone, type, select, see others' edits and carets, and undo and redo with on-screen buttons. | B17, B18 |
| FR17 | Typing with a keyboard that composes (Vietnamese Telex, Pinyin, Japanese kana) gives the same text as on a laptop, even when a friend edits at the same moment. | B19 |
| FR18 | Coming back to the app after the phone slept or switched apps reconnects at once and sends what was typed. | B2, B15, B18 |
| FR19 | A document opened before shows its last known text when the phone has no signal, and can be edited. | B20 |
| FR20 | Add Dipper to the home screen. It opens full screen with its own icon and works offline as in FR19. | B21 |

### 2.2 Non-functional

| ID | Requirement | Target | How it is checked |
| --- | --- | --- | --- |
| NFR13 | Cost | $0, and no card on file anywhere (Cris, 2026-12-14) | No paid plan in any runbook. Section 5.5 |
| NFR14 | An edit shows on a friend's screen soon, over the internet | Under 200 ms at p95, from the key press to the character on the friend's screen, when both are in the Toronto area and the relay is near them. Cris set 200 ms on 2026-12-21; it was a guess of 300 ms before. Whether a home connection through Funnel can meet it is not known | B10 run against the deployed address. If it misses, the report says how much of the time is the network |
| NFR15 | A phone back from sleep or another app is live again | Under 2 s after the page is visible, with signal | B18 tests with fake events, then by hand on one iPhone and one Android phone |
| NFR16 | First open on a phone | Page usable in under 3 s on a 4G connection **(guess target)**. Opens from cache after the first visit (B21) | Lighthouse mobile run, recorded in `docs/BENCHMARKS.md` |
| NFR17 | Phones and browsers | iOS Safari 17 or newer, Chrome on Android (newest two), plus desktop Chrome, Firefox and Safari | Playwright mobile projects (B17) plus a by-hand check list per release |
| NFR18 | Layout | Works from 360 px wide. Buttons at least 44 by 44 px. No sideways scrolling | B17 e2e test |
| NFR19 | Data safety | An acked op survives a relay crash (NFR5, already met). A lost disk or a lost account loses at most one week of edits | Backups in section 5.3 and a restore drill before friends use it |
| NFR20 | Availability | Step 1: while Cris's Mac is on. Step 2: always, within Cloudflare's free daily limits. A restart heals by itself in under 10 s of client retry (NFR10) | `/healthz`, plus the existing client retry |
| NFR21 | Abuse | No one person can open more than 20 sockets or send more than 50 messages a second per socket. At most 200 sockets in all | B14 tests |
| NFR22 | Privacy in logs | Logs hold no document text, no token and no key. They hold document names, counts and error codes | B16 test greps the log of a test run |

NFR2 (local keystroke under 16 ms) and NFR4 (no edit lost by a reload) stay as they are and now apply on phones too.

### 2.3 Load for the first year **(guess, from the MVP target)**

Cris and up to about 10 friends, a few documents, rarely more than 10 people in one document. The relay holds only
open documents in memory (NFR8). A busy minute is 10 people typing about 5 characters a second: 50 ops a second in,
about 500 frames a second out, each a few hundred bytes. That is tens of KB a second at the very most, and well under
1 GB of traffic a month in real use. Disk: the automerge-paper trace makes 53 MB of log for a 1.92 MB snapshot
(`docs/SYSTEM-DESIGN.md`, NFR7), a far heavier history than a friends' document. A 1 GB disk is plenty for the first
year. B5 (cut the log) does not cap the disk: old history moves to an archive file and stays. It cuts what the relay
reads to open a document.

On 2026-12-21 Cris set 100 people in one document as the next target after the MVP (`docs/SYSTEM-DESIGN.md`, NFR23
and section 6.12). The guess above stays the first year's load. Section 3.4 says what 100 people means on free
hosting.

## 3. Hosting

Cris's rule (2026-12-14): **free first, nothing to pay now, and no plan with a card on file that could be charged.**
Every option below was read on the provider's own pages on 2026-12-14. Paid hosting moves to the future list
(section 6.4).

### 3.1 What the relay needs from a host

- Long-lived WebSockets, and a home for each open document's room. The relay keeps a document's room in one place
  (`docs/SYSTEM-DESIGN.md`, 6.6), so two machines must never serve one document at once.
- Storage that survives restarts and deploys, for logs and snapshots. The relay acks an op only after it is stored
  (NFR5), so a temporary file system that is wiped on restart is not enough.
- TLS in front, so pages can use `wss://`. A page served over `https://` may only open `wss://` sockets
  (`config.ts` already follows this).
- Free with no card, per Cris's rule.

### 3.2 One address for the page and the relay

The page, `/healthz` and the WebSocket on `/ws` share one origin (B13). One address, one certificate, no
cross-origin rules, the page finds the relay with no setting. Both free paths below fit this: on the Mac the relay
serves the built page itself, and on Cloudflare the Worker serves the page as static assets. `?relay=` keeps
working, so the page can move to another host later with no code change.

### 3.3 Free options compared (read on 2026-12-14)

| Option | Card at signup | WebSockets | Storage that lasts | What breaks |
| --- | --- | --- | --- | --- |
| **A. Cris's Mac, shared with Tailscale Funnel** | Not needed for Funnel itself; Tailscale's page says Funnel "is available for all plans". The free plan's card rule was not read | Not stated on Tailscale's page **(unchecked)**. Funnel passes the TCP stream through, and people run WebSocket apps on it, but B16 must prove it on day one | Yes, the Mac's own disk, with today's file store and no code change | Only up while the Mac is awake and online. Funnel is "in beta", with bandwidth limits that are not given. Ports 443, 8443 or 10000 only. A fixed name like `https://<mac>.<tailnet>.ts.net` |
| **B. Cloudflare Workers with Durable Objects** | Not stated on the pricing page **(unchecked)**. If signup asks for a card, stop and tell Cris | Yes, with the hibernation API, so an idle document costs nothing | Yes, SQLite inside each Durable Object. 5 GB per free account. The limits page says 10 GB per object in its table and 1 GB on the Free plan in its FAQ; plan for 1 GB | Daily free limits, reset at 00:00 UTC (7 PM in Toronto): 100,000 requests, 13,000 GB-s of run time, 5 million rows read, 100,000 rows written. Over a limit, "operations may fail" until the reset. Needs a port of the relay (B22, B23). Free `*.workers.dev` name |
| C. Cris's Mac with a Cloudflare quick tunnel | No account at all | Yes | The Mac's disk | Cloudflare calls quick tunnels "intended for testing and development only". A new random name every run, so every link breaks on restart |
| D. Render free web service | Not needed ("No credit card is required") | Not stated for the free tier | **No.** The free service has no disk, and its free Postgres is deleted 30 days after creation plus a 14 day grace | Sleeps after 15 idle minutes, about a minute to wake, 750 hours a month. Every sleep wipes the log: unusable for Dipper |
| E. Fly.io free | No card for the first $1 of usage. The $5 a month allowance needs a card | Yes | Yes, volumes | One Machine and volume cost about $2.34 a month (section 6.4), so $1 runs out in under two weeks. Not free |
| F. Oracle Cloud Always Free | **Yes, a card is required** "for account setup and identity verification" | Yes, a whole VM | Yes, block volume | Breaks Cris's no-card rule. An account idle 30 days may be suspended. Free shapes are often "out of host capacity" |
| G. GitHub Pages | Not needed | No, static files only | No | Could host the page, but not the relay. Not needed: A and B serve the page themselves |

Sources: [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel),
[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/),
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Cloudflare quick tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/index.md),
[Render free tier](https://render.com/articles/platforms-with-a-real-free-tier-for-developers-in-2026),
[Fly.io pricing](https://docs.fly.io/about/pricing),
[Oracle Free Tier FAQ](https://www.oracle.com/cloud/free/faq/).

### 3.4 Do the Cloudflare free limits fit? **(computed from the guesses in 2.3)**

- **Rows written, 100,000 a day.** This is the tight one. The relay appends one batch per `ops` frame
  (`relay.ts`, `room.log.append(fresh)`), and the client sends about one frame per keystroke burst. If B22 writes
  one row per batch, three friends typing hard for two hours at 2 frames a second each is about 43,000 rows. Ten
  people for a whole evening could pass the limit. Whether SQLite index entries count as extra rows was not read
  **(unchecked)**, so the B22 spike measures rows per frame.
- **Requests, 100,000 a day.** A WebSocket open is one request. Incoming messages count 20 to 1 for billing; whether
  the free daily limit counts them the same way is not stated **(unchecked)**. Even at 1 to 1, 43,000 frames fit.
- **Run time, 13,000 GB-s a day.** With the hibernation API an idle document is not billed. Without it, a phone that
  leaves a tab open keeps the object running all day. The memory each object is billed at was not read
  **(unchecked)**, so B22 must use hibernation.
- **Storage, 1 GB per object.** A friends' document is far below that (2.3).

**What 100 people in one document means here (added 2026-12-21).** The pricing page was read again that day: 100,000
requests a day, 100,000 rows written a day, and 13,000 GB-s of run time a day billed at 128 MB, which is about 28
hours of one awake document. Messages going out are not charged. So the free limit is messages per day, not people
at once. The table counts an incoming message as one request, since the page does not say that the 20 to 1 rule
applies to the free limit, and it assumes each typist sends 2 messages a second with one row written per message
**(guess)**.

| Session | Messages and rows | Fits in one day? |
| --- | --- | --- |
| 3 friends typing for 2 hours | about 43,000 | Yes |
| 100 people in the document, 10 of them typing, for 1 hour | about 72,000 | Yes, once. A second such hour the same day does not fit |
| 100 people, 30 typing, for 1 hour | about 216,000 | No. The limit is reached after about 28 minutes, and writes fail until 00:00 UTC |

100 people watching is fine. What runs out is typing time: about 14 hours of one person typing per day in total,
across all documents. Two changes stretch that: the relay writes one row per window instead of one per message
(B32, now needed before B22), and a tab sends fewer messages a second (B31). Regular heavy use by 100 people needs
the paid plan (6.4) or Cris's Mac, which has no daily quota.

### 3.5 Recommendation: two free steps

**Step 1, now: Cris's Mac with Tailscale Funnel (option A).** It is the simplest free path that keeps snapshots
safe: today's relay and file store, unchanged, on a real disk, behind a fixed `https://` name. The work is B13, B6,
B14, B15 and a small B16 (a start script and a runbook). Friends can edit whenever Cris's Mac is on. Good for
trying Dipper with friends and learning what phones need.

**Step 2, later, when friends want it on when Cris's Mac is off: Cloudflare Workers with Durable Objects (option
B).** Always on, free within the limits in 3.4, storage that lasts, no machine to look after. It needs a port: one
Durable Object per document runs the existing `Relay` with a SQLite store (B22), then a deploy with a backup
script (B23). The port looks small because `relay.ts` and `snapshot.ts` import only `@dipper/core` and the store
types, none of `packages/core` imports `node:` modules, and the store interface is synchronous, like the Durable
Object SQL API **(the last point is from memory of Cloudflare's docs, check in B22)**. The real work is a relay that
wakes up after hibernation with no sessions in memory (B22, risk).

Not chosen: C changes its address every run, D wipes the log on every sleep, E is not free past $1, F needs a card,
G cannot run the relay.

When Cris is ready to pay, section 6.4 has the paid path. Both steps keep it open: the Mac runs the same server a
container would, and Workers Paid starts at $5 a month with the same code as step 2.

## 4. Phones

### 4.1 Options

| Option | What it takes | For | Against |
| --- | --- | --- | --- |
| A. Mobile web | The same page, laid out for a small screen | No store, no review, one codebase, works on every phone with a link | No home screen icon, browser bars take room. In a Safari tab, iOS deletes a site's IndexedDB after 7 days of Safari use without a visit (below) |
| B. Installable web app (PWA): A plus a manifest and a service worker | A manifest, icons, a hand-written service worker of about 80 lines | Home screen icon, full screen, opens offline, and on iOS the home screen app has its own storage clock, so the 7 day rule above does not hit it | iOS has no install prompt: the person taps Share, then Add to Home Screen. No background sync on iOS, so edits go out only while the app is open |
| C. Wrapper (Capacitor) around the same web app | A native project per platform, store listings | In the App Store and Play Store, native keyboard and push APIs | Apple's developer program fee and review, two more build pipelines. Gains little for a text editor that already runs in the browser |
| D. Native or React Native | A second editor, written again | Best feel | The core is TypeScript and could be shared, but both editor bindings, carets and the offline queue would be written again. Weeks of work for no new function |

**Recommendation: A, then B.** Build the phone layout first (B17), then make it installable (B21). Both are small,
reuse every line that exists, and a friend only needs a link. Keep C as a future option if store presence ever matters.
Do not do D.

Sources: [WebKit, full third party cookie blocking and more](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/)
(March 2020: script-writable storage, IndexedDB included, is deleted "after seven days of Safari use without user
interaction on the site"; "Web applications added to the home screen are not part of Safari and thus have their own
counter of days of use"). [WebKit, updates to storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/)
(August 2023: Safari 17 supports `navigator.storage.persist()`, granted by heuristics such as being opened as a home
screen web app). [MagicBell, PWA iOS limitations](https://www.magicbell.com/blog/pwa-ios-limitations-safari-support-complete-guide)
(March 2026, a vendor blog: no install prompt, no Background Sync on iOS).

### 4.2 Phone problems to plan for

1. **Sockets die in the background.** A phone that locks or switches apps freezes the page. The socket may close or
   just go silent, and the relay may keep the dead socket and show a ghost caret. Fixes: B2 (the client notices a
   silent link, already planned), B18 (reconnect at once on `visibilitychange`, `pageshow` and `online` instead of
   waiting for the retry timer), B15 (the relay pings sockets and drops the dead ones, so the ghost caret goes).
2. **No background sending.** Edits typed just before a phone locks stay in IndexedDB (NFR4 already holds) and go out
   when the app is opened again. That is the CRDT's job and it already works. Say it plainly in the page's status:
   "3 edits waiting to send" (FR7 exists).
3. **Keyboards that compose.** Vietnamese Telex, Pinyin and Japanese kana build a character over several key
   presses. The browser fires `compositionstart`, updates, then `compositionend`. The textarea editor today has no
   composition handling: if a friend's edit is written into the textarea in the middle of a composition, the
   keyboard can lose its place or double a letter **(guess, to test in B19)**. CodeMirror 6 handles composition itself
   but is untested here. B19 writes the test first, then holds remote writes into the textarea until
   `compositionend`.
4. **The on-screen keyboard covers the page.** Use `interactive-widget=resizes-content` in the viewport tag (Chrome
   on Android) and keep the caret in view with `visualViewport` on iOS. B17.
5. **No Ctrl+Z on a phone.** Undo and redo need buttons (B18 after B12).
6. **Offline open shows nothing.** Only unsent ops are stored, so a page opened on the subway shows no text until the
   relay answers. B20 keeps the last snapshot the page saw in IndexedDB and loads it first. It reuses the snapshot
   format the relay already writes, so no new format.
7. **Storage can be cleared.** A Safari tab not visited for 7 days of Safari use loses IndexedDB, unsent ops
   included. Mitigations: ask for `navigator.storage.persist()` (B21), steer phone users to Add to Home Screen, and
   show a warning in the status when the browser says storage is not persisted.
8. **Testing phones in CI.** Playwright can emulate a phone size, touch and user agent in Chromium and WebKit. Its
   WebKit is not real iOS Safari, so a short by-hand check list on a real iPhone and a real Android phone goes with
   every phone PR (B17 writes it).

## 5. Operations

### 5.1 Name, TLS and secure WebSockets

- **Step 1 (Mac).** Funnel gives a fixed name, `https://<mac>.<tailnet>.ts.net`, with a certificate it sets up by
  itself (it needs MagicDNS and HTTPS on in the tailnet). The page is `https://<name>/?doc=...#t=...` and opens
  `wss://<name>/ws` on its own origin (B13). The relay still listens on `127.0.0.1`; Funnel forwards to it.
- **Step 2 (Cloudflare).** A free `<worker>.<account>.workers.dev` name with Cloudflare's certificate. Same page
  and `/ws` paths.
- A custom domain is optional and later, about 10 to 20 USD a year **(guess)**, so it is in the future list.

### 5.2 Configuration and secrets

| Variable | Step 1, Mac | Step 2, Cloudflare | Secret |
| --- | --- | --- | --- |
| `PORT`, `HOST` | `8787`, `127.0.0.1` (Funnel forwards to it) | not used | no |
| `DATA_DIR` | a folder in Cris's home, outside the repo | not used, storage is in each Durable Object | no |
| `STATIC_DIR` | the built client | not used, Workers static assets | no |
| `DIPPER_KEY` | 32 random bytes, base64url, made once on the Mac, kept in a file outside the repo | the same kind of key, set with `wrangler secret` | yes |
| `DIPPER_ORIGINS` | `https://<mac>.<tailnet>.ts.net` | `https://<worker>.<account>.workers.dev` | no |
| `DIPPER_PUBLIC` | `1`: the start script refuses to run without `DIPPER_KEY` (B16) | always on | no |

Behind Funnel the relay sees every socket come from the Mac itself **(guess, Funnel's page does not say what
address the backend sees)**, so B14's per-address limit is off there and only the totals apply. On Cloudflare, the
client address comes from the `CF-Connecting-IP` header **(from memory of Cloudflare's docs, check in B23)**.

### 5.3 Backups and restore

- **Step 1 (Mac).** `DATA_DIR` holds every log and snapshot on the Mac's disk. Time Machine, if Cris uses it, already
  copies it. The runbook (B16) adds a one-line copy to a second folder, to run by hand or daily. A copy taken while
  the relay runs can end in half a log line; the loader already ignores a torn last line (`file-store.test.ts`).
  It could also hold the three files a cut rewrites from two different moments, which was not tested, so the
  runbook stops the relay for the copy (added with B16).
  A backup from before B34 opens with newer code. A log that newer code has added to does not open with code
  from before B34 (log header 3), so keep the backup taken before that update until the update is trusted.
- **Step 2 (Cloudflare).** B23 adds a route, guarded by `DIPPER_KEY`, that returns one document's newest snapshot
  and the log after it, and `scripts/backup-edge.mjs`, which Cris runs weekly to save every document to his Mac.
  Whether Cloudflare keeps its own copies of Durable Object storage on the free plan was not read **(unchecked)**.
- Before friends use either: one restore drill. Start a fresh relay from the backup, open a document, compare its
  text with the live one. Written as a check list in the runbook.

### 5.4 Logs and health

- `/healthz` (B13) answers `200` with `{"ok":true}` when the server is listening and `DATA_DIR` is writable, and
  `503` otherwise.
- One JSON line per event on stdout (B16): start, socket open and close (with document name and count, never text),
  refusals with their error code, store failures, snapshot failures. On the Mac they go to the terminal or a log
  file; on Cloudflare, `wrangler tail` shows them.
- On Cloudflare, B23 logs a warning line when a day's rows written pass 80% of the free 100,000, so a limit is seen
  before writes fail.

### 5.5 Cost

- $0. Neither step has a card on file, so neither can charge Cris. The worst case on Cloudflare's free plan is that
  writes fail for the rest of the day, until 7 PM in Toronto, not a bill.
- The Mac uses its own power and Cris's home upload. At the load in 2.3 that is tens of KB a second at most.

## 6. Build plan

Same rules as `docs/BRIEFS.md`: one brief per PR into `qa`, test first, a done check, every PR leaves the app
working, nothing starts before Cris approves it. Phase 1 (`docs/BRIEFS.md`, build order) comes first: B2 is needed for phones
and B12 for the undo buttons. Phase 2 (storage) can run before or after phases 3 and 4; none of them depends on it.

### 6.1 Phase 3: online for friends, free

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 1 | B13 | `feat/one-port` | Nothing visible. The relay serves the page, `/healthz` and `/ws` on one port; `npm run dev` unchanged | Small |
| 2 | B6 | `feat/join-token` | A document opens only with a link. Cris makes links with one command | Small to medium |
| 3 | B14 | `feat/relay-limits` | Nothing visible. One person cannot flood the relay | Small |
| 4 | B15 | `fix/drop-dead-sockets` | A friend whose phone died stops showing a caret within a minute | Small |
| 5 | B16 | `chore/share-from-mac` | One command shares Dipper from Cris's Mac at a fixed `https://` name. JSON logs and a runbook | Small |

End of step 1: a friend opens a link from anywhere on a laptop or phone and edits with Cris, while Cris's Mac is on.
This is the deploy MVP, at $0.

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 6 | B22 | `feat/edge-relay` | Nothing visible yet. The relay runs in a Durable Object with SQLite, locally with `wrangler dev`, and a measured rows-per-frame number | Medium |
| 7 | B23 | `chore/edge-deploy` | Dipper always on at a free `workers.dev` name, a weekly backup script, a runbook. Cris runs the first deploy | Small to medium |

End of step 2: always on, still $0, within the daily limits in 3.4.

### 6.2 Phase 4: phones

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 1 | B17 | `feat/mobile-layout` | The page fits a phone, the keyboard does not hide the caret | Small |
| 2 | B18 | `feat/phone-resume-undo` | Back from sleep, live in 2 s. Undo and redo buttons | Small |
| 3 | B19 | `fix/ime-composition` | Vietnamese, Chinese and Japanese keyboards type correctly while friends edit | Small to medium |
| 4 | B20 | `feat/local-doc-copy` | A document opened before shows its text with no signal | Medium |
| 5 | B21 | `feat/installable-app` | Add to Home Screen: own icon, full screen, opens offline | Small |

Phase 4 needs only step 1 of phase 3, so it can run before B22 and B23. End of phase 4: the Google Docs phone app
use case, in the browser, with no store.

### 6.3 Dependencies

- B18 needs B2 (silent link) and B12 (undo keys) from phase 1, and B17.
- B6 needs B13. B14 and B15 need B13. B16 needs B6, B14 and B15.
- B22 needs B6 and B14 (it reuses the token check and the limits) and B32 (one row written per window, see 3.4).
  B23 needs B22 and B16 (logs and runbook style).
- B19 and B21 need B17. B21 needs B20, since opening offline is only useful with the local copy.

B6, B2, B4, B24, B26 and B29 each raise the protocol version (rule in `docs/BRIEFS.md`).

### 6.4 Future, kept and not scheduled

- **Paid hosting, when Cris wants it.** Two paths were priced on 2026-12-14. Workers Paid has "a minimum charge of
  $5 USD per month" and runs step 2's code unchanged with higher limits. Or Fly.io: one `shared-cpu-1x` 256 MB
  Machine ($2.19) and a 1 GB volume ($0.15), about $2.34 a month in its cheapest regions, running today's Node
  server in a Docker image; that would need a brief for a `Dockerfile`, `fly.toml` and a container smoke test.
  Others read the same day: Railway $5 Hobby, DigitalOcean $4 droplet, Render $7 plus $0.25 per GB disk, Hetzner
  from $6.49 in Europe only. Sources: [Fly.io pricing](https://docs.fly.io/about/pricing),
  [Railway plans](https://docs.railway.com/pricing/plans.md),
  [DigitalOcean droplet pricing](https://digitalocean.com/pricing/droplets),
  [Render pricing](https://render.com/pricing.md),
  [Hetzner price adjustment](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/).
- An App Store and Play Store app with Capacitor, and push notifications when someone edits a document.
- A custom domain.
- Accounts (FR13) and per person access, replacing shared links.
- Version history (FR12).
- An uptime monitor and log storage.
- A second region or many relays (`docs/SYSTEM-DESIGN.md`, 6.6).

## 7. Decisions

Cris answered on 2026-12-21: free now, friends anywhere, no store app.

1. **Hosting is free.** Step 1 on Cris's Mac with Tailscale Funnel, step 2 on Cloudflare's free plan (3.5). No card
   on file anywhere (NFR13).
2. **Friends reach it from anywhere on the internet**, not only on Cris's home Wi-Fi. That is why B6 is in phase 3.
   In step 1 this holds only while Cris's Mac is on and Funnel is running; step 2 (B22, B23) removes that limit,
   still for free.
3. **No App Store or Play Store app for now.** Phones use the web app and Add to Home Screen (phase 4). A store app
   stays in the future list (6.4).

Budget was settled first, on 2026-12-14: $0, no card on file.
