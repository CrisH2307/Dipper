// The three things that are measured, behind one small interface. Each library is used the way its own
// documentation shows, with its default settings. README.md in this folder lists every setting.
import { readFileSync } from 'node:fs'
import { Doc, PROTOCOL_VERSION, decode, encode } from '@dipper/core'
import { LoroDoc } from 'loro-crdt'
import * as Y from 'yjs'
import { applyPatches } from '../core/bench/trace.ts'
import type { Patch } from '../core/bench/trace.ts'

/** One document of one library. */
export interface Replica {
  /** One transaction of a trace as one local edit. With a listener, the listener gets what a peer would be sent. */
  edit(patches: readonly Patch[]): void
  /** Take in what a peer sent. */
  receive(update: Uint8Array): void
  text(): string
  /** The document in the form the library saves it in. */
  save(): Uint8Array
}

export interface Library {
  readonly name: string
  readonly version: string
  /** What `save` writes, in a few words, for the table. */
  readonly savedForm: string
  /** True when the library keeps its data in the JavaScript heap, so that the heap number says what a document costs. */
  readonly inHeap: boolean
  /** A new empty document for agent number `agent`. `onUpdate` is called once per edit when given. */
  make(agent: number, onUpdate?: (update: Uint8Array) => void): Replica
  /** A document from its saved form. */
  load(saved: Uint8Array): Replica
}

const versionOf = (name: string): string => {
  const file = new URL(`../../node_modules/${name}/package.json`, import.meta.url)
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version
}

const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder()

// The client gives every page load a replica ID of 12 hex characters (`newReplicaId` in
// packages/client/src/config.ts). The IDs here have that length, and are fixed so that two runs give the same sizes.
const dipperAgent = (agent: number): string => `d1bbe5${agent.toString(16).padStart(6, '0')}`

const dipperReplica = (doc: Doc, onUpdate?: (update: Uint8Array) => void): Replica => ({
  edit: (patches) => {
    const before = doc.allOps().length
    applyPatches(doc, patches)
    if (onUpdate === undefined) return
    // What the sync client sends for these ops: one `ops` frame of JSON text.
    const ops = doc.allOps().slice(before)
    if (ops.length > 0) onUpdate(utf8.encode(encode({ v: PROTOCOL_VERSION, algorithm: doc.algorithm, t: 'ops', ops })))
  },
  receive: (update) => {
    const message = decode(fromUtf8.decode(update))
    if (message.t !== 'ops') throw new Error(`expected an ops frame, got ${message.t}`)
    doc.applyAll(message.ops)
    if (doc.pendingCount > 0) throw new Error('an op is still waiting for an op it depends on')
  },
  text: () => doc.text(),
  save: () => utf8.encode(JSON.stringify(doc.snapshot())),
})

/** Dipper with its default ordering (FugueMax) and store (tree). Saved as a snapshot, which holds no history. */
export const dipper: Library = {
  name: 'Dipper',
  version: 'this branch',
  savedForm: 'snapshot, JSON',
  inHeap: true,
  make: (agent, onUpdate) => dipperReplica(new Doc(dipperAgent(agent)), onUpdate),
  load: (saved) => {
    const doc = new Doc(dipperAgent(0xffffff))
    doc.loadSnapshot(JSON.parse(fromUtf8.decode(saved)))
    return dipperReplica(doc)
  },
}

/**
 * Dipper again, saved as its op log: the form that holds the whole history. Only `save` and `load` differ, so only
 * the saved size and the load time of this entry are reported.
 */
export const dipperLog: Library = {
  name: 'Dipper, op log',
  version: 'this branch',
  savedForm: 'every op, JSON',
  inHeap: true,
  make: (agent, onUpdate) => {
    const doc = new Doc(dipperAgent(agent))
    return { ...dipperReplica(doc, onUpdate), save: () => utf8.encode(JSON.stringify(doc.allOps())) }
  },
  load: (saved) => {
    const doc = new Doc(dipperAgent(0xffffff))
    doc.applyAll(JSON.parse(fromUtf8.decode(saved)))
    if (doc.pendingCount > 0) throw new Error('an op is still waiting for an op it depends on')
    return dipperReplica(doc)
  },
}

const yjsReplica = (doc: Y.Doc, onUpdate?: (update: Uint8Array) => void): Replica => {
  const text = doc.getText('text')
  if (onUpdate !== undefined) doc.on('update', (update: Uint8Array) => onUpdate(update))
  return {
    edit: (patches) => {
      doc.transact(() => {
        for (const [pos, del, ins] of patches) {
          if (del > 0) text.delete(pos, del)
          if (ins !== '') text.insert(pos, ins)
        }
      })
    },
    receive: (update) => Y.applyUpdate(doc, update),
    text: () => text.toString(),
    save: () => Y.encodeStateAsUpdate(doc),
  }
}

// Replica IDs. Each library draws a random one by default: Yjs 32 bits, Loro 64 bits. Here they are fixed, and
// agent 0 gets the lowest. Yjs puts some edits that were made at the same place at the same time in order by
// client ID. Tried on friendsforever: with agent 0 on the higher ID, Yjs ends with a text other than the one the
// trace records. With agent 0 on the lower ID all three end with the recorded text. Dipper and Loro end with it
// in both orders. Fixed IDs also give the same sizes on every run. The values are as long as most random ones, so
// no library sends smaller updates here than it would in real use.
const YJS_FIRST_CLIENT = 0x40000000
const LORO_FIRST_PEER = 2n ** 62n

/** Yjs with its defaults, apart from the client ID: garbage collection on, update format 1. */
export const yjs: Library = {
  name: 'Yjs',
  version: versionOf('yjs'),
  savedForm: 'encodeStateAsUpdate',
  inHeap: true,
  make: (agent, onUpdate) => {
    const doc = new Y.Doc()
    doc.clientID = YJS_FIRST_CLIENT + agent
    return yjsReplica(doc, onUpdate)
  },
  load: (saved) => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, saved)
    return yjsReplica(doc)
  },
}

const loroReplica = (doc: LoroDoc, onUpdate?: (update: Uint8Array) => void): Replica => {
  const text = doc.getText('text')
  if (onUpdate !== undefined) doc.subscribeLocalUpdates((update) => onUpdate(update))
  return {
    edit: (patches) => {
      for (const [pos, del, ins] of patches) {
        if (del > 0) text.delete(pos, del)
        if (ins !== '') text.insert(pos, ins)
      }
      doc.commit()
    },
    receive: (update) => {
      doc.import(update)
    },
    text: () => text.toString(),
    save: () => doc.export({ mode: 'snapshot' }),
  }
}

/** Loro with its defaults, apart from the peer ID: no timestamps. Its snapshot holds the whole history. */
export const loro: Library = {
  name: 'Loro',
  version: versionOf('loro-crdt'),
  savedForm: 'export, mode snapshot',
  // Loro is Rust compiled to WebAssembly. Its data is in the memory of that module, which the heap number does not count.
  inHeap: false,
  make: (agent, onUpdate) => {
    const doc = new LoroDoc()
    doc.setPeerId(LORO_FIRST_PEER + BigInt(agent))
    return loroReplica(doc, onUpdate)
  },
  load: (saved) => {
    const doc = new LoroDoc()
    doc.import(saved)
    return loroReplica(doc)
  },
}

export const LIBRARIES: Record<string, Library> = { dipper, 'dipper-log': dipperLog, yjs, loro }
