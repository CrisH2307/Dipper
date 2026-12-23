# Logs from before runs

These files were written by the file store as it was at commit `2b031f3`, before a line of a log could hold a run. Each line holds one op. `packages/server/test/logs-before-runs.test.ts` opens them with today's store.

Do not write them again with newer code: they are only worth keeping as long as older code wrote them.

| Folder | What it is |
| --- | --- |
| `uncut` | A log that was never cut, under a version 2 header, appended in batches of 7 |
| `cut` | A log cut at sequence number 30, with its base, its archive, and a snapshot at 50 |
| `v1` | The same lines under the header version 1 wrote, which names no base. The store at that commit could no longer write this header, so it was put in place by hand |

Each folder has an `expected.json` with the text and the version the document must open to. In all three, two replicas write the same short document: one after the other, and once at the same time.
