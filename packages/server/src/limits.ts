/**
 * Limits that keep one person or one broken page from using the relay up.
 * Everything here is plain arithmetic with the time handed in, so it is
 * tested without sockets and without waiting. `server.ts` applies it.
 */

/** 0 switches a limit off. */
export interface Limits {
  /** Sockets open at once, on the whole relay. */
  readonly maxSockets: number
  /** Sockets open at once from one client address. */
  readonly maxSocketsPerAddress: number
  /** Messages a socket may send per second, over time. */
  readonly messagesPerSecond: number
  /** Messages a socket may send at once before the rate counts. */
  readonly messageBurst: number
  /** Bytes that may wait in the relay for one client to read them. */
  readonly maxWaitingBytes: number
  /**
   * The header a proxy in front of the relay writes the client's address
   * into, in lower case. Null: there is no such proxy, and the address of
   * the connection counts.
   */
  readonly trustProxyHeader: string | null
}

export const NO_LIMITS: Limits = { maxSockets: 0, maxSocketsPerAddress: 0, messagesPerSecond: 0, messageBurst: 0, maxWaitingBytes: 0, trustProxyHeader: null }

/** What `main.ts` runs with when the environment names nothing. The reasons are in docs/DESIGN.md, "Limits (B14)". */
export const DEFAULT_LIMITS: Limits = {
  maxSockets: 200,
  maxSocketsPerAddress: 20,
  messagesPerSecond: 50,
  messageBurst: 200,
  maxWaitingBytes: 128 * 1024 * 1024,
  trustProxyHeader: null,
}

const MIB = 1024 * 1024

/**
 * Read the limits from the environment. A setting that is missing or empty
 * keeps its default. A value that is not a whole number from 0 up stops the
 * start with the setting's name: a typo must not pass for "no limit".
 */
export const readLimits = (env: Readonly<Record<string, string | undefined>>): Limits => {
  const count = (name: string, fallback: number): number => {
    const text = env[name]
    if (text === undefined || text === '') return fallback
    const value = Number(text)
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(value)) throw new RangeError(`${name} must be a whole number from 0 up (0 switches the limit off), got ${JSON.stringify(text)}`)
    return value
  }
  const messagesPerSecond = count('DIPPER_MESSAGES_PER_SECOND', DEFAULT_LIMITS.messagesPerSecond)
  const messageBurst = count('DIPPER_MESSAGE_BURST', DEFAULT_LIMITS.messageBurst)
  if (messagesPerSecond > 0 && messageBurst === 0) {
    throw new RangeError('DIPPER_MESSAGE_BURST must be at least 1 while DIPPER_MESSAGES_PER_SECOND is on: with a burst of 0 no message could ever pass')
  }
  const header = env.DIPPER_TRUST_PROXY
  // The letters a header name may have, and a hyphen in it: `true` or `1` is a likely slip, and names no header.
  if (header !== undefined && header !== '' && !/^[a-z0-9]+(-[a-z0-9]+)+$/i.test(header)) {
    throw new RangeError(`DIPPER_TRUST_PROXY must be the name of the header your proxy writes the client's address into, like x-forwarded-for, got ${JSON.stringify(header)}`)
  }
  return {
    maxSockets: count('DIPPER_MAX_SOCKETS', DEFAULT_LIMITS.maxSockets),
    maxSocketsPerAddress: count('DIPPER_MAX_SOCKETS_PER_ADDRESS', DEFAULT_LIMITS.maxSocketsPerAddress),
    messagesPerSecond,
    messageBurst,
    maxWaitingBytes: count('DIPPER_MAX_WAITING_MB', DEFAULT_LIMITS.maxWaitingBytes / MIB) * MIB,
    trustProxyHeader: header === undefined || header === '' ? null : header.toLowerCase(),
  }
}

/** How many sockets are open, in all and per client address. */
export class SocketCounts {
  private readonly maxAll: number
  private readonly maxPerAddress: number
  private readonly perAddress = new Map<string, number>()
  private all = 0

  constructor(maxAll: number, maxPerAddress: number) {
    this.maxAll = maxAll
    this.maxPerAddress = maxPerAddress
  }

  /** Whether one more socket from `address` fits. Counts nothing: call `add` when the socket is open. */
  verdict(address: string): 'ok' | 'full' | 'address-full' {
    if (this.maxAll > 0 && this.all >= this.maxAll) return 'full'
    if (this.maxPerAddress > 0 && (this.perAddress.get(address) ?? 0) >= this.maxPerAddress) return 'address-full'
    return 'ok'
  }

  add(address: string): void {
    this.all++
    this.perAddress.set(address, (this.perAddress.get(address) ?? 0) + 1)
  }

  remove(address: string): void {
    const held = this.perAddress.get(address)
    if (held === undefined) return
    this.all--
    // An address with no socket left is forgotten, so the map is as large as the number of sockets at most.
    if (held === 1) this.perAddress.delete(address)
    else this.perAddress.set(address, held - 1)
  }

  get size(): number {
    return this.all
  }

  /** How many addresses have a socket open. */
  get addresses(): number {
    return this.perAddress.size
  }
}

/**
 * The pace of one socket: a bucket that holds up to `burst` messages and
 * earns `perSecond` more each second. A message costs one. The bucket may go
 * below zero, because a message that has arrived is handled either way:
 * `take` then says how long the socket should not be read from, which is the
 * time it takes to earn the debt back.
 */
export class Pace {
  private readonly perSecond: number
  private readonly burst: number
  private tokens: number
  private last: number

  /** `now` in milliseconds, from a clock that does not go back. */
  constructor(perSecond: number, burst: number, now: number) {
    this.perSecond = perSecond
    this.burst = burst
    this.tokens = burst
    this.last = now
  }

  /** Count one message that arrived at `now`. Returns 0, or the milliseconds to stop reading for. */
  take(now: number): number {
    this.earn(now)
    this.tokens -= 1
    return this.wait()
  }

  /** The milliseconds still to wait at `now`, without counting a message. 0 once the debt is earned back. */
  owed(now: number): number {
    this.earn(now)
    return this.wait()
  }

  private earn(now: number): void {
    // A clock that went back earns nothing and loses nothing.
    if (now <= this.last) return
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) * this.perSecond) / 1000)
    this.last = now
  }

  private wait(): number {
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens * 1000) / this.perSecond)
  }
}

/**
 * The address a socket is counted under. The address of the connection,
 * unless a header is trusted: then the last address in that header, which is
 * the one the proxy itself saw. Whatever stands before it was sent by the
 * client. Without the setting the header is ignored, because anyone can send
 * such a header to a relay that is not behind that proxy.
 */
export const clientAddress = (remote: string | undefined, headers: Readonly<Record<string, string | string[] | undefined>>, trustHeader: string | null): string => {
  let address = remote
  if (trustHeader !== null) {
    const value = headers[trustHeader.toLowerCase()]
    const last = (Array.isArray(value) ? value.join(',') : (value ?? ''))
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .at(-1)
    if (last !== undefined) address = last
  }
  // One machine must not count twice because its IPv4 address came wrapped as IPv6.
  return (address ?? 'unknown').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
}

/** What `sendWithin` needs of a socket. A `ws` socket fits. */
export interface Sendable {
  send(data: string): void
  /** Bytes handed to the socket that the client has not taken yet. */
  readonly bufferedAmount: number
  /** Close at once, without a goodbye: a client that reads nothing would not read that either. */
  terminate(): void
}

/**
 * Send `data`, then cut the socket off if more than `limit` bytes wait for
 * its client. The relay keeps one byte for every byte a client has not read
 * (docs/BENCHMARKS.md, "A client that stops reading"). A client that was cut
 * off connects again and asks for what it lacks, as after any drop.
 */
export const sendWithin = (socket: Sendable, data: string, limit: number): void => {
  socket.send(data)
  if (limit > 0 && socket.bufferedAmount > limit) socket.terminate()
}
