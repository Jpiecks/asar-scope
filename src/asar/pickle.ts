/**
 * Minimal reader for Electron's "pickle" framing (Chromium base::Pickle).
 *
 * Only the subset the ASAR index uses is implemented: a 32-bit length prefix
 * followed by an aligned payload. Every read is bounds-checked so a corrupted
 * or truncated archive throws instead of returning mangled bytes.
 */

export class PickleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PickleError'
  }
}

export class PickleReader {
  private readonly buf: Buffer
  private pos: number

  constructor(buf: Buffer, start = 0) {
    this.buf = buf
    this.pos = start
  }

  get remaining(): number {
    return this.buf.length - this.pos
  }

  private ensure(bytes: number, what: string): void {
    if (this.pos + bytes > this.buf.length) {
      throw new PickleError(
        `truncated pickle: need ${bytes} bytes for ${what} at ${this.pos}, only ${this.remaining} left`,
      )
    }
  }

  readUInt32(): number {
    this.ensure(4, 'uint32')
    const value = this.buf.readUInt32LE(this.pos)
    this.pos += 4
    return value
  }

  /** Length-prefixed byte string, padded to a 4-byte boundary. */
  readString(): Buffer {
    const length = this.readUInt32()
    const padded = align4(length)
    this.ensure(padded, 'string body')
    const body = this.buf.subarray(this.pos, this.pos + length)
    this.pos += padded
    return body
  }

  /** Read a pickle whose payload is unknown length: [payloadSize][payload]. */
  readPayload(): Buffer {
    const payloadSize = this.readUInt32()
    this.ensure(payloadSize, 'payload')
    const body = this.buf.subarray(this.pos, this.pos + payloadSize)
    this.pos += payloadSize
    return body
  }
}

export function align4(n: number): number {
  return n + ((4 - (n % 4)) % 4)
}
