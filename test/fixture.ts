import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * A minimal, spec-following ASAR writer used only by the test suite.
 *
 * It exists so the reader is validated against the documented on-disk layout
 * ([8-byte size pickle][header pickle][concatenated file data]) instead of
 * against whatever the reader happens to assume. It is deliberately separate
 * from src/ so a bug in the reader cannot cancel out a matching bug here.
 */

export interface FixtureFile {
  /** Path inside the archive, POSIX-style. */
  path: string
  content: string | Buffer
  /** Store outside the archive and reference via the `.unpacked` sibling dir. */
  unpacked?: boolean
  executable?: boolean
}

function align4(n: number): number {
  return n + ((4 - (n % 4)) % 4)
}

function pickleString(value: Buffer): Buffer {
  const padding = align4(value.length) - value.length
  const size = Buffer.alloc(4)
  size.writeUInt32LE(value.length, 0)
  const payload = Buffer.concat([size, value, Buffer.alloc(padding)])
  // Chromium's Pickle prefixes the payload with its own total size.
  const total = Buffer.alloc(4)
  total.writeUInt32LE(4 + payload.length, 0)
  return Buffer.concat([total, payload])
}

interface DirNode {
  files: Record<string, unknown>
}

export async function writeAsar(archivePath: string, files: FixtureFile[]): Promise<void> {
  const root: DirNode = { files: {} }
  const blobs: { offset: number; data: Buffer }[] = []
  let offset = 0

  for (const file of files) {
    const dir = root
    const parts = file.path.split('/')
    const name = parts.pop()!
    let cursor: DirNode = dir
    for (const part of parts) {
      const existing = cursor.files[part] as DirNode | undefined
      if (!existing) {
        const created: DirNode = { files: {} }
        cursor.files[part] = created
        cursor = created
      } else {
        cursor = existing
      }
    }

    const data = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8')
    const padding = align4(data.length) - data.length

    cursor.files[name] = {
      size: data.length,
      offset: String(offset),
      ...(file.unpacked ? { unpacked: true } : {}),
      ...(file.executable ? { executable: true } : {}),
    }

    if (!file.unpacked) {
      blobs.push({ offset, data: Buffer.concat([data, Buffer.alloc(padding)]) })
      offset += data.length + padding
    }
  }

  const headerJson = Buffer.from(
    JSON.stringify({ version: 2, files: root.files } as unknown),
    'utf8',
  )
  const headerPickle = pickleString(headerJson)

  const sizePickle = Buffer.alloc(8)
  sizePickle.writeUInt32LE(4, 0)
  sizePickle.writeUInt32LE(headerPickle.length, 4)

  const body = Buffer.concat(blobs.map((blob) => blob.data))

  await fs.mkdir(path.dirname(archivePath), { recursive: true })
  await fs.writeFile(archivePath, Buffer.concat([sizePickle, headerPickle, body]))

  const unpackedFiles = files.filter((f) => f.unpacked)
  if (unpackedFiles.length > 0) {
    for (const file of unpackedFiles) {
      const destination = path.join(`${archivePath}.unpacked`, ...file.path.split('/'))
      await fs.mkdir(path.dirname(destination), { recursive: true })
      const data = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8')
      await fs.writeFile(destination, data)
    }
  }
}
