import { describe, expect, it } from 'vitest'
import { DEFAULT_LIMITS, NO_LIMITS, Pace, SocketCounts, clientAddress, readLimits, sendWithin } from '../src/limits.ts'

describe('the pace of one socket', () => {
  it('lets a burst through at once, and says how long to wait after it', () => {
    const pace = new Pace(50, 200, 0)
    for (let i = 0; i < 200; i++) expect(pace.take(0)).toBe(0)
    // One message over: one fiftieth of a second.
    expect(pace.take(0)).toBe(20)
    expect(pace.take(0)).toBe(40)
  })

  it('rounds a wait up, so reading never starts while something is still owed', () => {
    const pace = new Pace(30, 1, 0)
    expect(pace.take(0)).toBe(0)
    // One over at 30 a second is a third of a tenth of a second.
    expect(pace.take(0)).toBe(34)
    expect(pace.owed(33)).toBe(1)
    expect(pace.owed(34)).toBe(0)
  })

  it('holds back a socket that sends 300 messages in one second, for as long as the rate says', () => {
    const pace = new Pace(50, 200, 0)
    let wait = 0
    for (let i = 0; i < 300; i++) wait = pace.take(Math.floor((i * 1000) / 300))
    // 300 sent, 200 from the burst and almost 50 earned in that second: about 50 over, which is one second.
    expect(wait).toBeGreaterThan(900)
    expect(wait).toBeLessThanOrEqual(1100)
  })

  it('never holds back a socket that sends 40 a second for a minute', () => {
    const pace = new Pace(50, 200, 0)
    for (let i = 0; i < 40 * 60; i++) expect(pace.take(i * 25)).toBe(0)
  })

  it('never holds back a socket that sends exactly the rate, for an hour', () => {
    const pace = new Pace(50, 200, 0)
    let held = 0
    for (let i = 0; i < 50 * 3600; i++) if (pace.take(i * 20) > 0) held++
    expect(held).toBe(0)
  })

  it('is even again once the wait it named has passed', () => {
    const pace = new Pace(50, 200, 0)
    let wait = 0
    for (let i = 0; i < 260; i++) wait = pace.take(0)
    expect(wait).toBe(1200)
    // After the wait the debt is paid and nothing is saved up: the next message is one over again.
    expect(pace.take(1200)).toBe(20)
    // A second later 50 are earned.
    for (let i = 0; i < 49; i++) expect(pace.take(2220)).toBe(0)
  })

  it('says how long is still owed, without counting a message', () => {
    const pace = new Pace(50, 200, 0)
    expect(pace.owed(0)).toBe(0)
    for (let i = 0; i < 230; i++) pace.take(0)
    // 30 over: 600 ms. Asking changes nothing.
    expect(pace.owed(0)).toBe(600)
    expect(pace.owed(0)).toBe(600)
    expect(pace.owed(200)).toBe(400)
    expect(pace.owed(600)).toBe(0)
    expect(pace.owed(5000)).toBe(0)
    // The time that passed while asking was earned once, not twice: 4.4 s after the debt was paid is the whole burst.
    for (let i = 0; i < 200; i++) expect(pace.take(5000)).toBe(0)
    expect(pace.take(5000)).toBe(20)
  })

  it('saves up no more than the burst, however long the socket was quiet', () => {
    const pace = new Pace(50, 200, 0)
    for (let i = 0; i < 200; i++) expect(pace.take(3_600_000)).toBe(0)
    expect(pace.take(3_600_000)).toBe(20)
  })

  it('is not moved by a clock that goes back', () => {
    const pace = new Pace(50, 2, 1000)
    expect(pace.take(1000)).toBe(0)
    expect(pace.take(500)).toBe(0)
    expect(pace.take(500)).toBe(20)
    // Time counts again from the latest moment seen, not from the earlier one.
    expect(pace.take(1020)).toBe(20)
  })
})

describe('the count of sockets', () => {
  it('refuses the third socket of one address at a limit of 2, and leaves the others alone', () => {
    const counts = new SocketCounts(200, 2)
    expect(counts.verdict('10.0.0.1')).toBe('ok')
    counts.add('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('ok')
    counts.add('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('address-full')
    expect(counts.verdict('10.0.0.2')).toBe('ok')
  })

  it('gives a place back when a socket closes', () => {
    const counts = new SocketCounts(200, 1)
    counts.add('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('address-full')
    counts.remove('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('ok')
  })

  it('gives back one place for one closed socket, not the whole address', () => {
    const counts = new SocketCounts(200, 2)
    counts.add('10.0.0.1')
    counts.add('10.0.0.1')
    counts.remove('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('ok')
    counts.add('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('address-full')
    expect(counts.size).toBe(2)
  })

  it('refuses everyone once the relay is full, whatever the address', () => {
    const counts = new SocketCounts(3, 2)
    counts.add('10.0.0.1')
    counts.add('10.0.0.2')
    expect(counts.verdict('10.0.0.3')).toBe('ok')
    counts.add('10.0.0.3')
    expect(counts.verdict('10.0.0.4')).toBe('full')
    // Full comes first: it is the truer answer for an address that is also at its own limit.
    counts.add('10.0.0.1')
    expect(counts.verdict('10.0.0.1')).toBe('full')
    counts.remove('10.0.0.2')
    counts.remove('10.0.0.3')
    expect(counts.verdict('10.0.0.1')).toBe('address-full')
    expect(counts.verdict('10.0.0.4')).toBe('ok')
  })

  it('has no limit where the limit is 0', () => {
    const none = new SocketCounts(0, 0)
    for (let i = 0; i < 1000; i++) {
      expect(none.verdict('10.0.0.1')).toBe('ok')
      none.add('10.0.0.1')
    }
    const perAddressOff = new SocketCounts(2, 0)
    perAddressOff.add('10.0.0.1')
    perAddressOff.add('10.0.0.1')
    expect(perAddressOff.verdict('10.0.0.1')).toBe('full')
  })

  it('keeps nothing about an address whose sockets are all closed', () => {
    const counts = new SocketCounts(0, 20)
    for (let i = 0; i < 1000; i++) counts.add(`10.0.${i >> 8}.${i & 255}`)
    expect(counts.size).toBe(1000)
    expect(counts.addresses).toBe(1000)
    for (let i = 0; i < 1000; i++) counts.remove(`10.0.${i >> 8}.${i & 255}`)
    expect(counts.size).toBe(0)
    expect(counts.addresses).toBe(0)
    // A close that was never counted changes nothing.
    counts.remove('10.9.9.9')
    expect(counts.size).toBe(0)
    counts.add('10.0.0.1')
    expect(counts.size).toBe(1)
  })
})

describe('the address a socket is counted under', () => {
  it('is the address of the connection, whatever a header says, unless a header is trusted', () => {
    expect(clientAddress('203.0.113.7', { 'x-forwarded-for': '198.51.100.1' }, null)).toBe('203.0.113.7')
    expect(clientAddress('203.0.113.7', {}, null)).toBe('203.0.113.7')
  })

  it('is the last address of the trusted header: the one the proxy itself saw', () => {
    expect(clientAddress('127.0.0.1', { 'x-forwarded-for': '198.51.100.1' }, 'x-forwarded-for')).toBe('198.51.100.1')
    // What stands before it came from the client, who can write anything there.
    expect(clientAddress('127.0.0.1', { 'x-forwarded-for': '10.1.1.1, 198.51.100.1' }, 'x-forwarded-for')).toBe('198.51.100.1')
    expect(clientAddress('127.0.0.1', { 'x-forwarded-for': ['10.1.1.1', '10.2.2.2 , 198.51.100.9 '] }, 'x-forwarded-for')).toBe('198.51.100.9')
    // Node hands header names over in lower case, whatever case the setting names.
    expect(clientAddress('127.0.0.1', { 'x-real-ip': '198.51.100.2' }, 'X-Real-IP')).toBe('198.51.100.2')
  })

  it('falls back to the connection when the trusted header is missing or empty', () => {
    expect(clientAddress('127.0.0.1', {}, 'x-forwarded-for')).toBe('127.0.0.1')
    expect(clientAddress('127.0.0.1', { 'x-forwarded-for': '' }, 'x-forwarded-for')).toBe('127.0.0.1')
    expect(clientAddress('127.0.0.1', { 'x-forwarded-for': ' , ' }, 'x-forwarded-for')).toBe('127.0.0.1')
  })

  it('counts an IPv4 address the same whether it comes plain or wrapped as IPv6', () => {
    expect(clientAddress('::ffff:203.0.113.7', {}, null)).toBe('203.0.113.7')
    expect(clientAddress('::FFFF:203.0.113.7', {}, null)).toBe('203.0.113.7')
    expect(clientAddress('2001:db8::1', {}, null)).toBe('2001:db8::1')
    expect(clientAddress('127.0.0.1', { 'x-forwarded-for': '::ffff:198.51.100.1' }, 'x-forwarded-for')).toBe('198.51.100.1')
  })

  it('has one name for every connection whose address is not known', () => {
    expect(clientAddress(undefined, {}, null)).toBe('unknown')
  })
})

describe('limits from the environment', () => {
  it('are the defaults when nothing is set', () => {
    expect(readLimits({})).toEqual(DEFAULT_LIMITS)
    expect(DEFAULT_LIMITS).toEqual({
      maxSockets: 200,
      maxSocketsPerAddress: 20,
      messagesPerSecond: 50,
      messageBurst: 200,
      maxWaitingBytes: 128 * 1024 * 1024,
      trustProxyHeader: null,
    })
    // An empty value is "not set", as for every other setting of the relay.
    expect(readLimits({ DIPPER_MAX_SOCKETS: '' })).toEqual(DEFAULT_LIMITS)
  })

  it('takes each setting, and 0 switches a limit off', () => {
    expect(
      readLimits({
        DIPPER_MAX_SOCKETS: '50',
        DIPPER_MAX_SOCKETS_PER_ADDRESS: '0',
        DIPPER_MESSAGES_PER_SECOND: '10',
        DIPPER_MESSAGE_BURST: '30',
        DIPPER_MAX_WAITING_MB: '8',
        DIPPER_TRUST_PROXY: 'X-Forwarded-For',
      }),
    ).toEqual({ maxSockets: 50, maxSocketsPerAddress: 0, messagesPerSecond: 10, messageBurst: 30, maxWaitingBytes: 8 * 1024 * 1024, trustProxyHeader: 'x-forwarded-for' })
    expect(readLimits({ DIPPER_MAX_SOCKETS: '0', DIPPER_MESSAGES_PER_SECOND: '0', DIPPER_MAX_WAITING_MB: '0' })).toMatchObject({ maxSockets: 0, messagesPerSecond: 0, maxWaitingBytes: 0 })
  })

  it('stops on a value that is not a whole number from 0 up, and names the setting', () => {
    for (const name of ['DIPPER_MAX_SOCKETS', 'DIPPER_MAX_SOCKETS_PER_ADDRESS', 'DIPPER_MESSAGES_PER_SECOND', 'DIPPER_MESSAGE_BURST', 'DIPPER_MAX_WAITING_MB']) {
      for (const bad of ['-1', '1.5', 'ten', '1e3', ' 5', '0x10', '99999999999999999999']) {
        expect(() => readLimits({ [name]: bad }), `${name}=${bad}`).toThrow(name)
      }
    }
  })

  it('stops on a rate with no burst: no message could ever pass', () => {
    expect(() => readLimits({ DIPPER_MESSAGE_BURST: '0' })).toThrow('DIPPER_MESSAGE_BURST')
    // With the rate off, the burst means nothing and is not judged.
    expect(readLimits({ DIPPER_MESSAGES_PER_SECOND: '0', DIPPER_MESSAGE_BURST: '0' })).toMatchObject({ messagesPerSecond: 0 })
  })

  it('stops on a proxy header that is not the name of a header', () => {
    for (const bad of ['x forwarded for', 'x-forwarded-for: 1.2.3.4', 'true', '1', 'yes']) expect(() => readLimits({ DIPPER_TRUST_PROXY: bad }), bad).toThrow('DIPPER_TRUST_PROXY')
    expect(readLimits({ DIPPER_TRUST_PROXY: 'x-real-ip' }).trustProxyHeader).toBe('x-real-ip')
  })

  it('has a set of limits that limits nothing', () => {
    expect(NO_LIMITS).toEqual({ maxSockets: 0, maxSocketsPerAddress: 0, messagesPerSecond: 0, messageBurst: 0, maxWaitingBytes: 0, trustProxyHeader: null })
  })
})

describe('a socket whose client stopped reading', () => {
  const socket = (waiting: number[]) => {
    const sent: string[] = []
    let cut = 0
    return {
      sent,
      cuts: () => cut,
      send: (data: string) => void sent.push(data),
      // What is waiting after each send, as the socket reports it.
      get bufferedAmount(): number {
        return waiting[Math.min(sent.length, waiting.length) - 1] ?? 0
      },
      terminate: () => void cut++,
    }
  }

  it('is sent to as long as what waits for it stays within the limit', () => {
    const s = socket([100, 1000, 1000])
    for (const frame of ['a', 'b', 'c']) sendWithin(s, frame, 1000)
    expect(s.sent).toEqual(['a', 'b', 'c'])
    expect(s.cuts()).toBe(0)
  })

  it('is cut off once more than the limit waits for it', () => {
    const s = socket([100, 1001])
    sendWithin(s, 'a', 1000)
    expect(s.cuts()).toBe(0)
    sendWithin(s, 'b', 1000)
    expect(s.sent).toEqual(['a', 'b'])
    expect(s.cuts()).toBe(1)
  })

  it('is never cut off where the limit is 0', () => {
    const s = socket([10 ** 12])
    sendWithin(s, 'a', 0)
    expect(s.cuts()).toBe(0)
  })
})
