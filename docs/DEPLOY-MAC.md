# Share Dipper from Cris's Mac

This is the runbook for step 1 of the free plan ([DEPLOYMENT.md](DEPLOYMENT.md), section 3.5). After it, a friend
opens a link like `https://<mac>.<tailnet>.ts.net/?doc=...#t=...` on a laptop or a phone and edits with Cris.

It works while three things are true: the Mac is on and awake, `npm run share` runs, and `tailscale funnel` runs.
Stop either command and nobody outside can reach Dipper.

Every step here is done by Cris, on his Mac, with his own Tailscale account. Nothing in the repo runs `tailscale`.

## Read this first

- **Cost.** $0. Tailscale's page says "Tailscale Funnel is available for all plans." Whether its sign up asks for a
  card was not read. If it does, stop: the plan in DEPLOYMENT.md is "no card".
- **Two names become public.** Switching HTTPS on puts the name of the Mac in Tailscale and the name of the tailnet
  on a public list of certificates. Tailscale's words: "Do not enable the HTTPS feature if any of your machine names
  contain sensitive information." To give the Mac a plain name first: Tailscale admin console, **Machines**, the
  menu with three dots on the Mac's row, **Edit machine name**.
- **Funnel is in beta**, with bandwidth limits that Tailscale does not publish.
- **Which Tailscale app.** Tailscale recommends the Standalone app for macOS. Its pages do not agree on whether
  that app can run Funnel (see the table at the end). Start with the Standalone app. If step 4 refuses, stop and
  say so: the next thing to try is then a different install, and that is a new decision.
- **The key.** `DIPPER_KEY` is what every link is made with. Whoever has it can make a link to any document. It lives
  in one file in the home folder, outside the repo, and is never printed.

## One time

### 1. Install Tailscale and sign in

Tailscale's page [Three ways to run Tailscale on macOS](https://tailscale.com/docs/concepts/macos-variants) links
the Standalone app, from its package server. Install it, open it, and sign in with your account.

### 2. Get the `tailscale` command

In the Tailscale app: **Settings**, the **CLI integration** section, **Show me how**, then **Install Now**.
Tailscale's page says this "installs a `tailscale` CLI launcher to `/usr/local/bin/tailscale`".

Check that it answers:

```bash
tailscale status
```

### 3. Make the key, once

```bash
mkdir -p ~/.dipper && chmod 700 ~/.dipper
( umask 077; printf 'export DIPPER_KEY=%s\n' "$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")" > ~/.dipper/env )
```

This writes a new random key into `~/.dipper/env`, a file only you can read. The key does not show on the screen.
Running it again replaces the key, and every link made with the old key stops working.

### 4. Find the address, and switch Funnel on for the tailnet

```bash
tailscale funnel 8787
```

The first time, Tailscale's page says the command "triggers a web interface that prompts you to approve enabling
Funnel". Approving it creates the HTTPS certificates and allows Funnel for the tailnet. This is the moment the two
names become public.

When it runs, it prints the address under "Available on the internet", like `https://<mac>.<tailnet>.ts.net`. Copy
that address. Then press Ctrl-C to switch Funnel off again. Nothing was shared: Dipper is not running yet.

If it says MagicDNS or HTTPS is not enabled: Tailscale admin console, **DNS** page, turn on **MagicDNS**, then
under **HTTPS Certificates** choose **Enable HTTPS**.

### 5. Put the address in the settings file

Replace both addresses with the one you copied. No `/` at the end.

```bash
printf 'export DIPPER_ORIGINS=%s\nexport DIPPER_BASE=%s\n' 'https://YOUR-MAC.YOUR-TAILNET.ts.net' 'https://YOUR-MAC.YOUR-TAILNET.ts.net' >> ~/.dipper/env
```

`DIPPER_ORIGINS` tells the relay which site's pages may connect. `DIPPER_BASE` tells the link command where links
point.

## Every time you share

### 6. Start Dipper (terminal 1, in the repo)

```bash
source ~/.dipper/env
npm run share
```

It builds the editor page and starts the relay on `http://127.0.0.1:8787`. Documents are kept in `~/dipper-data`.
It is ready when a line with `"event":"start"` shows. It refuses to start, with one sentence, when the key or the
address is missing.

### 7. Switch Funnel on (terminal 2)

```bash
tailscale funnel 8787
```

Leave it running. A new address can take a while to work: Tailscale's page says "Public DNS records can take up to
10 minutes to show up for your tailnet domain."

### 8. Make a link (terminal 3, in the repo)

```bash
source ~/.dipper/env
node scripts/make-link.mjs --new --role write
```

It prints one link for a new document. Send it yourself, to the people who should have it. Whoever has the link
has its role until it runs out (30 days, or `--days 7`).

- `--role read`: may read. `--role write`: may read and type. `--role owner`: may also delete the document.
- For a document that exists, name it in place of `--new`: `node scripts/make-link.mjs <id> --role read`. The id is
  what the address carries after `?doc=`.
- Open your own documents through a link too. The page at `http://127.0.0.1:8787` is refused by design: it is not
  the site in `DIPPER_ORIGINS`.

### 9. The first time only: the phone check

1. On the Mac, open the link in a browser.
2. On a phone with Wi-Fi off, on mobile data, open the same link.
3. Type on both. Each should see the other's text and caret within a second.

This check settles one open question: Tailscale's pages do not say whether WebSockets pass through Funnel. If the
page loads on the phone but stays on "Connecting", stop and report it. The fallback for one test evening is option
C in DEPLOYMENT.md, section 3.3.

## Stop sharing

1. Terminal 2: press Ctrl-C. Funnel is off. Tailscale's words: a session "ends when you press `Ctrl+C` or quit the
   terminal session".
2. Check that nothing is shared any more:

   ```bash
   tailscale funnel status
   ```

3. Terminal 1: press Ctrl-C. The relay writes a `stop` line and ends.

To clear every Funnel setting of this Mac at once:

```bash
tailscale funnel reset
```

## Back up the documents

Everything is in `~/dipper-data`. Stop `npm run share` first (Ctrl-C), copy, start again:

```bash
mkdir -p ~/dipper-backups
cp -R ~/dipper-data ~/dipper-backups/$(date +%Y-%m-%d)
```

Why stop first: the relay sometimes rewrites three files of a document, one after the other. A copy taken at that
moment could hold them from two different moments, and whether such a copy opens was not tested. Stopped, that
cannot happen. If Time Machine is on, it copies the folder as well, running or not.

The key is not in that folder. Keep a copy of `~/.dipper/env` somewhere safe if old links should keep working after
a lost disk.

## The restore drill, once before friends use it

It starts a second relay from a copy of a backup, on another port, for this Mac alone. The live relay is not
touched. Use the date of a backup you made.

```bash
cp -R ~/dipper-backups/2026-12-24 /tmp/dipper-restore-drill
source ~/.dipper/env
DATA_DIR=/tmp/dipper-restore-drill PORT=8788 DIPPER_ORIGINS=http://127.0.0.1:8788 npm run share
```

In another terminal, make a read link that points at the drill:

```bash
source ~/.dipper/env
node scripts/make-link.mjs <id> --role read --base http://127.0.0.1:8788
```

Open that link in a browser on the Mac and compare the text with the live document. Then Ctrl-C the drill and
delete `/tmp/dipper-restore-drill`.

## Read the log

`npm run share` prints one line of JSON per event. A line holds names of documents, counts and codes. It never
holds text, a title, a link or the key, and never the message of an error.

| `event` | When | Fields |
| --- | --- | --- |
| `start` | The relay listens | `host`, `port`, `page`, `data` (the folder), `key` (only true or false), `public`, `origins`, `limits` |
| `join` | Someone opened a document | `doc`, `room` (connections in that document now), `role` |
| `leave` | Someone left, or the relay stopped | `doc`, `room` (connections left) |
| `delete` | An owner deleted a document | `doc`, `room` (connections it closed) |
| `refused` | Someone was turned away | `step`, `code`, `doc`, and `sockets` for step `connect` |
| `failure` | Something broke on the relay's side | `what` (`store`, `snapshot`, `cut`, `server`), `doc`, `error` (the kind), `code` (of the system, like `ENOSPC` for a full disk) |
| `stop` | The relay ended cleanly | |

Codes of `refused`:

- step `connect`: `wrong-site` (a page of a site that is not in `DIPPER_ORIGINS`), `wrong-path`, `relay-full` (200
  connections), `address-full`.
- step `message`: `forbidden` (no link, a link for another document, a link that ran out, or a reader that tried
  to write), `gone` (the document was deleted), `bad-message`, `agent-in-use`, and the other error codes of the
  protocol.

To keep the log in a file, with only the script's own words on the screen:

```bash
npm run --silent share >> ~/.dipper/relay.log
```

## When something is wrong

| What you see | What it means | What to do |
| --- | --- | --- |
| `not started: DIPPER_PUBLIC=1 says ... DIPPER_KEY` | This terminal does not have the settings | `source ~/.dipper/env`, then start again |
| `not started: DATA_DIR must be a folder outside the repo` | The documents would live inside the repo | Leave `DATA_DIR` unset, or name a folder elsewhere |
| A friend's page says it needs a link, and the log shows `refused` with `forbidden` | The link ran out, or was made with another key | Make a new link |
| Every page stays on "Connecting", and the log shows `refused` with `wrong-site` | `DIPPER_ORIGINS` is not the address in the browser | Fix the address in `~/.dipper/env`, start again |
| Nobody outside can open the address | Funnel is off, the Mac sleeps, or the name is new | Check terminal 2, wake the Mac, wait up to 10 minutes for a new name |
| The log shows `failure` with `code` `ENOSPC` | The disk is full | Free space. Nothing that was confirmed to a page is lost |

The Mac must stay awake. `caffeinate -i npm run share` keeps it from sleeping while Dipper runs. That command is
macOS's own and was not tried here.

## What was checked, and what was not

Checked on 2026-12-23, by reading Tailscale's pages:

| Claim in this runbook | Where it is from |
| --- | --- |
| `tailscale funnel 8787` shares local port 8787 at `https://<mac>.<tailnet>.ts.net`, on public port 443 | [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel): the example `tailscale funnel 3000` and its output. [tailscale funnel command](https://tailscale.com/docs/reference/tailscale-cli/funnel): the target can be a port number, and "you must use one of the allowed ports: `443`, `8443`, or `10000`" |
| Without `--bg` it ends at Ctrl-C | [Tailscale's post on Serve and Funnel](https://tailscale.com/blog/reintroducing-serve-funnel), 2023-10-30. The command page says only that `--bg` "runs persistently in the background until you turn it off" |
| `tailscale funnel status`, `tailscale funnel reset` | The command page |
| The first run asks for approval in a web page, and that creates the certificates | The Funnel page |
| MagicDNS and HTTPS in the admin console, and the public list | [Enabling HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates) |
| The CLI of the Standalone app | [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli) |
| Renaming a machine | [Machine names](https://tailscale.com/docs/concepts/machine-names) |

Not stated on those pages, so not known:

- **Whether WebSockets pass through Funnel.** Step 9 settles it.
- **Whether the Standalone Mac app can run Funnel.** The Funnel page says in one place that Funnel can share ports
  with the App Store and Standalone apps, and in its list of limits that Funnel on macOS needs the open source
  variant. The table on [Three ways to run Tailscale on macOS](https://tailscale.com/docs/concepts/macos-variants)
  lists Funnel for the open source variant only. Step 4 settles it.
- **Which address the relay sees for a visitor.** So `npm run share` switches the limit per address off, and the
  limit on all connections (200) still holds.
- **Funnel's bandwidth limits.**

Checked here, on Linux, with sockets and no browser: `npm run smoke:share` (the share start from end to end), the
commands of steps 3, 5, 6 and 8, the backup, the restore drill, and the log kept in a file. Not checked: anything
on a Mac, any `tailscale` command, a browser, a phone.
