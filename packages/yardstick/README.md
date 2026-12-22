# Yardstick: Dipper next to Yjs and Loro

For development only. Nothing in Dipper imports this package, and it is never part of a build. It exists to answer
one question with numbers from one machine: how far is Dipper from two well known CRDT libraries?

Dipper's own CRDT stays written from scratch. Yjs and Loro are installed here as development dependencies for the
comparison and for nothing else (`AGENTS.md`, "Code"). A test keeps them out of everything that ships:
`packages/client/test/no-libraries.test.ts`.

## Run it

```
npm run bench:yardstick
```

which is `node --expose-gc packages/yardstick/run.ts`. It takes about two minutes and prints markdown tables. It
exits with 0 only when all three end each trace with the text the trace records.

Options: `--trace friendsforever` for one trace, `--libs dipper,yjs` for some of the columns, `--warmup 1 --runs 3`
for a quick look.

## What is measured

Two recorded editing sessions from `packages/core/bench/traces`: automerge-paper (one writer, 259,778 edits) and
friendsforever (two writers, 26,078 edits). Every edit of a trace is one edit in each library: one `Doc.insert` or
`Doc.delete` in Dipper, one `transact` in Yjs, one `commit` in Loro.

| Row | What it is |
| --- | --- |
| Apply all edits | A new document makes every edit of the trace. For the trace with two writers there is one document per writer, and each also takes in what the other sent, one edit at a time. |
| Load from the saved form | From the saved bytes, already in memory, to a document that has returned its text. |
| Saved size | The bytes of the saved form, and the same after gzip. |
| Sent to a peer, per edit | The bytes one edit sends to the other side, averaged over all edits. Dipper: the `ops` frame its sync client sends, as JSON. Yjs: the `update` event. Loro: `subscribeLocalUpdates`. |
| Heap, after GC | Growth of the JavaScript heap while the document is alive, after three forced collections. |
| Resident memory | Growth of the memory the operating system counts for the process. It includes memory outside the JavaScript heap, where Loro keeps its data. |

Times are the median of 10 runs after 3 runs to warm up, as in `packages/core/bench/replay.ts`. Every library runs
in a fresh process for every trace, and each memory number comes from a process that did nothing else.

## Settings, all of them

| | Dipper | Yjs | Loro |
| --- | --- | --- | --- |
| Version | this branch | the one in `package.json` | the one in `package.json` |
| Set up | `new Doc(agent)`: FugueMax ordering, tree store | `new Y.Doc()`, one `Y.Text`, garbage collection on (the default), update format 1 | `new LoroDoc()`, one text container, no timestamps (the default) |
| Replica ID | 12 hex characters, as the pages make them | fixed, as long as a random one | fixed, as long as a random one |
| Saved form | `Doc.snapshot()` as JSON. It holds no history | `Y.encodeStateAsUpdate` | `export({ mode: 'snapshot' })`. It holds the whole history |
| Load | `JSON.parse`, `Doc.loadSnapshot` | `Y.applyUpdate` into a new document | `import` into a new document |

The column "Dipper, op log" is Dipper saved as its whole list of ops, the form that holds the history. Only its
saved size, load time and memory after load are its own.

Why the replica IDs are fixed is written in `libraries.ts`.

## What the numbers do not show

- The saved forms are not the same thing. Dipper's snapshot holds no history. Yjs with garbage collection on drops
  the text of deleted characters. Loro's snapshot holds everything. Compare with that in mind.
- Dipper sends JSON text. Yjs and Loro send binary. Part of the gap on the wire is that.
- Resident memory is rough. The JavaScript engine does not hand memory back to the system at once, so a library
  that makes much short lived data looks larger than its heap number.
- One machine, a shared virtual machine, one Node version. The bracket after each time shows the noise.
- Positions are counted in UTF-16 units by Yjs and Loro and in code points by Dipper. The traces hold no character
  where the two differ, and the script stops if one ever does.
- Automerge and Diamond Types are not measured.
