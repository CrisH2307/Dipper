# Dipper deployment and phone plan

This is the plan to put Dipper on the internet, so that Cris and his friends can edit one document together from
laptops and phones, the way the Google Docs phone app works. It follows `docs/SYSTEM-DESIGN.md` and does not repeat it.
The briefs, one per PR, are B13 to B21 in `docs/BRIEFS.md`, plus B6, which moves from future into this plan.

State read on `qa` at `0492666` and the `docs/system-design` branch at `8ef38a5`. Prices were read on the providers'
own pages on 2026-12-14. A line marked **(guess)** was not checked against a source.

## 1. Goal and scope

**In one sentence.** Cris sends a friend a link, the friend opens it on a phone or a laptop anywhere, and both edit
the same document live, even through a subway ride with no signal.

What already works and does not change: the CRDT, the relay with rooms, the op log, snapshots, the offline queue in
IndexedDB, both editors. What is missing is everything between "works on my machine" and "works for a friend":

| Gap today | Where it shows | Plan |
| --- | --- | --- |
| The relay binds `127.0.0.1` and has no auth (NFR9) | `packages/server/src/server.ts` | B6 signed links, moved from future into phase 3 |
| The page guesses the relay at `ws://<host>:8787` | `packages/client/src/config.ts` | B13: one port, the relay at `/ws` on the page's own origin |
| No health check, no container, no host | nothing exists | B13, B16 |
| Dead phone sockets stay open on the relay, so a friend's caret stays after their phone sleeps | B2 out of scope | B15 |
| No limit on sockets or messages | B6 out of scope | B14 |
| The page is laid out for a laptop, undo is keys only, input from phone keyboards that compose (Vietnamese Telex, Chinese, Japanese) is untested | client | B17 to B19 |
| A page opened with no signal shows no text: only unsent ops are kept, not the document (`docs/DESIGN.md`, M6) | `offline-queue.ts` | B20 |
| Not installable, no icon, no offline app shell | client | B21 |

Out of scope for now: an App Store or Play Store app, push notifications, accounts (FR13), version history (FR12),
more than one relay. They are listed in section 7.

## 2. Requirements

### 2.1 Functional

| ID | Requirement | Brief |
| --- | --- | --- |
| FR14 | Open Dipper from a public `https://` address with a link, on a laptop or a phone, with nothing installed. | B13, B16 |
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
| NFR13 | Cost | Under the monthly ceiling Cris sets (proposed: 5 USD a month) | Provider bill, checked monthly. Section 5.5 |
| NFR14 | An edit shows on a friend's screen soon, over the internet | Under 300 ms at p95 when both are in the Toronto area and the relay is near them **(guess target)** | B10 run against the deployed address |
| NFR15 | A phone back from sleep or another app is live again | Under 2 s after the page is visible, with signal | B18 tests with fake events, then by hand on one iPhone and one Android phone |
| NFR16 | First open on a phone | Page usable in under 3 s on a 4G connection **(guess target)**. Opens from cache after the first visit (B21) | Lighthouse mobile run, recorded in `docs/BENCHMARKS.md` |
| NFR17 | Phones and browsers | iOS Safari 17 or newer, Chrome on Android (newest two), plus desktop Chrome, Firefox and Safari | Playwright mobile projects (B17) plus a by-hand check list per release |
| NFR18 | Layout | Works from 360 px wide. Buttons at least 44 by 44 px. No sideways scrolling | B17 e2e test |
| NFR19 | Data safety | An acked op survives a relay crash (NFR5, already met). A lost disk loses at most one day of edits | Daily volume snapshots (section 5.3) and a restore drill before friends use it |
| NFR20 | Availability | Best effort, one machine. A deploy or restart heals by itself in under 10 s of client retry (NFR10) | `/healthz` check by the host, plus the existing client retry |
| NFR21 | Abuse | No one person can open more than 20 sockets or send more than 50 messages a second per socket. At most 200 sockets in all | B14 tests |
| NFR22 | Privacy in logs | Logs hold no document text, no token and no key. They hold document names, counts and error codes | B16 test greps the log of a test run |

NFR2 (local keystroke under 16 ms) and NFR4 (no edit lost by a reload) stay as they are and now apply on phones too.

### 2.3 Load for the first year **(guess, from the MVP target)**

Cris and up to about 10 friends, a few documents, rarely more than 10 people in one document. The relay holds only
open documents in memory (NFR8). A busy minute is 10 people typing about 5 characters a second: 50 ops a second in,
about 500 frames a second out, each a few hundred bytes. That is tens of KB a second at the very most, and well under
1 GB of traffic a month in real use. Disk: the automerge-paper trace makes 53 MB of log for a 1.92 MB snapshot
(`docs/SYSTEM-DESIGN.md`, NFR7), a far heavier history than a friends' document. A 1 GB disk is plenty for the first
year, and B5 (cut the log) caps growth later.

## 3. Hosting

### 3.1 What the relay needs from a host

- A process that runs all the time, with long-lived WebSockets. That rules out pay-per-request functions, and hosts
  that stop a service after a few idle minutes.
- A little disk that survives restarts and deploys (`DATA_DIR`: logs and snapshots). The relay writes with `fsync`
  and acks only after (NFR5), so the disk must be a real attached disk, not a temporary file system.
- Exactly one machine. The relay keeps a document's room in one process (`docs/SYSTEM-DESIGN.md`, 6.6), so two
  machines would split a document. No autoscaling.
- TLS in front, so pages can use `wss://`. A page served over `https://` may only open `wss://` sockets
  (`config.ts` already follows this).
- Close to Toronto, for latency.

### 3.2 One service or two

| Option | For | Against |
| --- | --- | --- |
| A. One service (chosen): the relay process also serves the built web app and `/healthz`, and takes WebSockets on `/ws` | One deploy, one address, one TLS certificate, no cross-origin rules, the page finds the relay with no setting. One thing to back up and watch | About 60 lines of static file serving in `server.ts`, which must refuse paths outside the build folder |
| B. Static host for the page (for example Cloudflare Pages or GitHub Pages) plus a relay elsewhere | Page served from a CDN, the relay does less | Two deploys and two addresses, the relay address baked into the build, `Origin` allow list across two hosts |

At this size the CDN buys nothing a phone would notice, and option A halves the moving parts. If the page ever needs a
CDN, B13's design keeps `?relay=` working, so the page can move out without a code change.

### 3.3 Hosts compared (prices on 2026-12-14)

| Host | What Dipper would use | Price per month | Disk that persists | Notes |
| --- | --- | --- | --- | --- |
| **Fly.io (chosen)** | One Machine, `shared-cpu-1x`, 256 MB, one 1 GB volume | $2.19 machine + $0.15 volume = about **$2.34**, in its cheapest regions (Ashburn, Secaucus). Outbound data $0.02 per GB in North America. Shared IPv4 and IPv6 free | Yes, volumes ($0.15 per GB) | Runs a Docker image, TLS and `*.fly.dev` name free, WebSockets through its proxy. Free plan: $5 of usage a month once a card is added, up to 3 Machines, which would cover this. Toronto region price not shown on the page |
| Railway | One service with a volume | $5 Hobby subscription, which includes $5 of usage. RAM $10 per GB a month, so about $2.50 for 256 MB **(computed)** plus CPU use | Yes, $0.15 per GB, up to 5 GB on Hobby | Fine too. Costs about twice Fly for this size, and usage billing is harder to predict |
| DigitalOcean droplet | Smallest Basic droplet, run the container with Caddy for TLS | $4 (512 MiB, 10 GiB SSD, 500 GiB transfer) or $6 (1 GiB) | Yes, the droplet's own disk | Toronto is one of its locations (price there not shown). A whole server to patch, firewall and back up yourself. Backups +20% weekly |
| Render | Web service with a disk | $7 (512 MB) + $0.25 per GB disk | Paid only | The free web service sleeps after 15 idle minutes and cannot attach a disk, so it would lose the log on every restart. Unusable on the free tier |
| Hetzner Cloud | CX23 | $6.49 (Germany or Finland) | Yes | Cheap but far from Toronto. Its US locations start at CPX11, $20.49 |
| Cris's Mac plus a tunnel | `npm run dev` style relay on the Mac, a Cloudflare Tunnel in front | $0 | The Mac's disk | Only up while the Mac is awake. Cloudflare's quick tunnels are "intended for testing and development only" and get a random name each run. Good for one evening's test, not for friends |

Sources: [Fly.io pricing](https://docs.fly.io/about/pricing), [Railway plans](https://docs.railway.com/pricing/plans.md),
[DigitalOcean droplet pricing](https://digitalocean.com/pricing/droplets),
[Render pricing](https://render.com/pricing.md) and [Render free tier](https://render.com/docs/free),
[Hetzner price adjustment](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/),
[Cloudflare quick tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/index.md).

### 3.4 Recommendation

**Fly.io, one `shared-cpu-1x` 256 MB Machine with a 1 GB volume, in Toronto (`yyz`) if the region is offered for
volumes, otherwise Ashburn (`iad`).** Expected cost: about $2.40 a month, likely covered by Fly's $5 monthly usage on
the free plan with a card. Why:

- It is the cheapest host that has every item in 3.1: always on, a real disk, WebSockets, TLS and a name for free.
- It runs a plain Docker image, so moving to a droplet later is a `docker run` and a copy of `/data`, nothing more.
- No server to patch.

Against it: one Machine on one disk is a single point of failure (NFR20 accepts that). A Fly volume lives on one
physical server **(guess, check in Fly's volume docs at setup)**. Daily snapshots cover a lost disk (NFR19).

Fly's pricing page says a stopped Machine is still billed for its root file system, and a volume is billed while
detached. Auto stop is left off, so a friend never waits for a cold start; at $2.19 a month it is not worth the
saving.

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

Start with Fly's free `<app>.fly.dev` name and certificate. The page is `https://<app>.fly.dev/?doc=...#t=...` and
it opens `wss://<app>.fly.dev/ws` on its own origin (B13). Fly's proxy ends TLS and forwards to the Machine's
internal port. A custom domain is optional and later: about 10 to 20 USD a year **(guess)**, and Fly issues its
certificate.

### 5.2 Configuration and secrets

| Variable | Value on Fly | Secret |
| --- | --- | --- |
| `PORT` | `8080` | no |
| `HOST` | `0.0.0.0` (B6 refuses this without a key, which is the point) | no |
| `DATA_DIR` | `/data`, the volume's mount | no |
| `DIPPER_KEY` | 32 random bytes, base64url, made once on Cris's Mac | yes, `fly secrets set` only, never in the repo |
| `DIPPER_ORIGINS` | `https://<app>.fly.dev` | no |
| `DIPPER_TRUST_PROXY` | `fly`, so B14 reads the client address from Fly's `Fly-Client-IP` header and nowhere else | no |

### 5.3 Backups and restore

- The volume holds every document's log and snapshots. **(guess, check in Fly's volume docs at setup)** Fly takes
  daily snapshots of volumes and keeps them for a few days; its pricing page says the first 10 GB of volume
  snapshots each month are free.
- Once a week, Cris pulls a copy of `/data` to his Mac (the runbook in B16 gives the command). A copy taken while the
  relay runs can end in half a log line. The loader already ignores a torn last line (`file-store.test.ts`), so the
  copy is still good.
- Before friends use it: one restore drill. Restore last night's snapshot to a new volume, start a Machine on it,
  open a document, compare its text with the live one. Written as a check list in the runbook.

### 5.4 Logs and health

- `/healthz` (B13) answers `200` with `{"ok":true}` when the server is listening and `DATA_DIR` is writable, and
  `503` otherwise. Fly checks it every 15 s and restarts the Machine when it fails.
- One JSON line per event on stdout (B16): start, socket open and close (with document name and count, never text),
  refusals with their error code, store failures, snapshot failures. `fly logs` shows them. No log storage is paid
  for.
- **(guess)** No uptime monitor at first. If friends rely on it, a free external check on `/healthz` is a later
  step.

### 5.5 Cost ceiling

- One Machine, fixed size, no autoscaling: the machine part of the bill cannot grow by itself.
- The two parts that can grow are outbound data ($0.02 per GB) and volume size. B14's limits and the 1 GB volume
  bound both. A doubled volume costs $0.15 more.
- **(guess)** Fly's pricing page shows no hard spending cap. The runbook says to check the bill on the first day of
  each month and what to do if it passes the ceiling: scale to zero with `fly scale count 0`, which stops the page
  but keeps the volume.

## 6. Build plan

Same rules as `docs/BRIEFS.md`: one brief per PR into `qa`, test first, a done check, every PR leaves the app
working, nothing starts before Cris approves it. Phase 1 (B10, B11, B12, B2, B1) comes first: B2 is needed for phones
and B12 for the undo buttons. Phase 2 (storage) can run before or after phases 3 and 4; none of them depends on it.

### 6.1 Phase 3: online for friends

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 1 | B13 | `feat/one-port` | Nothing visible. The relay serves the page, `/healthz` and `/ws` on one port; `npm run dev` unchanged | Small |
| 2 | B6 | `feat/join-token` | A document opens only with a link. Cris makes links with one command | Small to medium |
| 3 | B14 | `feat/relay-limits` | Nothing visible. One person cannot flood the relay | Small |
| 4 | B15 | `fix/drop-dead-sockets` | A friend whose phone died stops showing a caret within a minute | Small |
| 5 | B16 | `chore/deploy-config` | A Docker image, Fly config, JSON logs and a runbook. Cris runs the first deploy himself | Small |

End of phase 3: a friend opens a link from anywhere on a laptop and edits with Cris. This is the deploy MVP.

### 6.2 Phase 4: phones

| Order | Brief | Branch | What a person gets | Size |
| --- | --- | --- | --- | --- |
| 1 | B17 | `feat/mobile-layout` | The page fits a phone, the keyboard does not hide the caret | Small |
| 2 | B18 | `feat/phone-resume-undo` | Back from sleep, live in 2 s. Undo and redo buttons | Small |
| 3 | B19 | `fix/ime-composition` | Vietnamese, Chinese and Japanese keyboards type correctly while friends edit | Small to medium |
| 4 | B20 | `feat/local-doc-copy` | A document opened before shows its text with no signal | Medium |
| 5 | B21 | `feat/installable-app` | Add to Home Screen: own icon, full screen, opens offline | Small |

End of phase 4: the Google Docs phone app use case, in the browser, with no store.

### 6.3 Dependencies

- B18 needs B2 (silent link) and B12 (undo keys) from phase 1, and B17.
- B6 needs B13. B14 and B15 need B13. B16 needs B6, B14 and B15.
- B19 and B21 need B17. B21 needs B20, since opening offline is only useful with the local copy.

B6, B2 and B4 each raise the protocol version (rule in `docs/BRIEFS.md`).

### 6.4 Future, kept and not scheduled

- An App Store and Play Store app with Capacitor, and push notifications when someone edits a document.
- A custom domain.
- Accounts (FR13) and per person access, replacing shared links.
- Version history (FR12).
- An uptime monitor and log storage.
- A second region or many relays (`docs/SYSTEM-DESIGN.md`, 6.6).

## 7. Open questions for Cris

1. **Monthly budget.** Proposed ceiling: 5 USD a month, which the Fly plan fits with room to spare.
2. **Who must reach it.** Proposed: friends anywhere on the internet, not only on Cris's home Wi-Fi. That is why B6
   moves from future into phase 3. If home Wi-Fi only is enough, phase 3 shrinks to running the relay on the Mac.
3. **Store app.** Proposed: no App Store or Play Store for now; phones use the web app and Add to Home Screen.
