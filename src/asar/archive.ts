import { promises as fs } from 'node:fs'
import path from 'node:path'

import { PickleReader } from './pickle.js'

export type AsarNode =
  | { readonly type: 'directory'; readonly files: Record<string, AsarNode> }
  | {
      readonly type: 'file'
      readonly path: string
      readonly size: number
      readonly offset: number
      readonly unpacked: boolean
      readonly executable: boolean
      readonly integrity?: Record<string, string>
    }
  | { readonly type: 'symlink'; readonly path: string; readonly target: string }

export interface AsarHeader {
  readonly version?: number
  readonly files: Record<string, AsarNode>
}

export interface AsarEntry {
  /** POSIX-style path relative to the archive root. */
  readonly path: string
  readonly type: 'file' | 'directory' | 'symlink'
  readonly size: number
  readonly unpacked: boolean
  readonly executable: boolean
  readonly target?: string
}

export interface OpenOptions {
  /** Refuse archives whose index exceeds this size. Guards against hostile headers. */
  maxHeaderBytes?: number
}

const DEFAULT_MAX_HEADER = 64 * 1024 * 1024

/**
 * A read-only view over an Electron `app.asar` archive.
 *
 * Nothing here writes to the archive and nothing here executes code from it.
 * The only filesystem reads are the archive itself and an optional sibling
 * `.unpacked` directory.
 */
export class AsarArchive {
  readonly archivePath: string
  readonly header: AsarHeader
  readonly headerBytes: number
  readonly entryCount: number
  private readonly dataOffset: number
  private readonly handle: fs.FileHandle
  private readonly unpackedRoot: string

  private constructor(
    archivePath: string,
    handle: fs.FileHandle,
    header: AsarHeader,
    headerBytes: number,
    entryCount: number,
  ) {
    this.archivePath = archivePath
    this.handle = handle
    this.header = header
    this.headerBytes = headerBytes
    this.dataOffset = 8 + headerBytes
    this.entryCount = entryCount
    this.unpackedRoot = `${archivePath}.unpacked`
  }

  static async open(archivePath: string, options: OpenOptions = {}): Promise<AsarArchive> {
    const resolved = path.resolve(archivePath)
    const handle = await fs.open(resolved, 'r')
    try {
      const sizeBuf = Buffer.alloc(8)
      const { bytesRead } = await handle.read(sizeBuf, 0, 8, 0)
      if (bytesRead !== 8) {
        throw new Error(`${resolved} is too small to be an ASAR archive`)
      }

      const sizeField = new PickleReader(sizeBuf)
      sizeField.readUInt32() // payload length of the first pickle (always 4)
      const headerBytes = sizeField.readUInt32()
      const limit = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER
      if (headerBytes === 0 || headerBytes > limit) {
        throw new Error(
          `implausible ASAR index size (${headerBytes} bytes, limit ${limit}) — not an ASAR archive?`,
        )
      }

      const headerBuf = Buffer.alloc(headerBytes)
      const headerRead = await handle.read(headerBuf, 0, headerBytes, 8)
      if (headerRead.bytesRead !== headerBytes) {
        throw new Error('ASAR index is truncated')
      }

      const payloadSize = new PickleReader(headerBuf)
      payloadSize.readUInt32()
      const json = new PickleReader(headerBuf, 4).readString().toString('utf8')

      let parsed: unknown
      try {
        parsed = JSON.parse(json)
      } catch (cause) {
        throw new Error(`ASAR index is not valid JSON: ${(cause as Error).message}`)
      }

      const root = parsed as { version?: number; files?: unknown }
      if (!root || typeof root !== 'object' || typeof root.files !== 'object' || root.files === null) {
        throw new Error('ASAR index has no "files" object')
      }

      const header: AsarHeader = {
        version: typeof root.version === 'number' ? root.version : undefined,
        files: root.files as Record<string, AsarNode>,
      }

      const entries = flatten(header.files)
      return new AsarArchive(resolved, handle, header, headerBytes, entries.length)
    } catch (cause) {
      await handle.close()
      throw cause
    }
  }

  list(): AsarEntry[] {
    return flatten(this.header.files)
  }

  find(relativePath: string): AsarEntry | undefined {
    const wanted = normalize(relativePath)
    if (wanted === '') {
      return { path: '', type: 'directory', size: 0, unpacked: false, executable: false }
    }
    const node = lookup(this.header.files, wanted)
    if (!node) return undefined
    return toEntry(wanted, node)
  }

  /** Read a file's bytes. Symlinks resolve to their target, one hop deep. */
  async read(relativePath: string): Promise<Buffer> {
    const entry = this.find(relativePath)
    if (!entry) throw new Error(`not in archive: ${relativePath}`)
    return this.readEntry(entry)
  }

  async readEntry(entry: AsarEntry): Promise<Buffer> {
    if (entry.type === 'directory') {
      throw new Error(`${entry.path} is a directory`)
    }
    if (entry.type === 'symlink') {
      if (!entry.target) throw new Error(`${entry.path} is a symlink with no target`)
      return this.read(entry.target)
    }

    if (entry.unpacked) {
      const source = path.join(this.unpackedRoot, ...entry.path.split('/'))
      return fs.readFile(source)
    }

    const node = lookup(this.header.files, entry.path)
    if (!node || node.type !== 'file') throw new Error(`${entry.path} is not a regular file`)

    const buf = Buffer.alloc(node.size)
    if (node.size === 0) return buf
    const { bytesRead } = await this.handle.read(buf, 0, node.size, this.dataOffset + node.offset)
    if (bytesRead !== node.size) {
      throw new Error(`${entry.path} is truncated (${bytesRead}/${node.size} bytes)`)
    }
    return buf
  }

  async readText(relativePath: string): Promise<string> {
    return (await this.read(relativePath)).toString('utf8')
  }

  async close(): Promise<void> {
    await this.handle.close()
  }
}

function flatten(
  files: Record<string, AsarNode>,
  prefix = '',
  out: AsarEntry[] = [],
  seen = new Set<string>(),
): AsarEntry[] {
  for (const [name, raw] of Object.entries(files)) {
    const childPath = prefix ? `${prefix}/${name}` : name
    if (seen.has(childPath)) continue
    seen.add(childPath)
    const node = normalizeNode(childPath, raw)
    out.push(toEntry(childPath, node))
    if (node.type === 'directory') flatten(node.files, childPath, out, seen)
  }
  return out
}

function normalizeNode(childPath: string, raw: AsarNode): AsarNode {
  const candidate = raw as Record<string, unknown>
  if (candidate.files && typeof candidate.files === 'object') {
    return {
      type: 'directory',
      files: candidate.files as Record<string, AsarNode>,
    }
  }
  if (typeof candidate.link === 'string') {
    return { type: 'symlink', path: childPath, target: candidate.link }
  }
  return {
    type: 'file',
    path: childPath,
    size: typeof candidate.size === 'number' ? candidate.size : 0,
    offset: Number(candidate.offset ?? 0),
    unpacked: candidate.unpacked === true,
    executable: candidate.executable === true,
    integrity: candidate.integrity as Record<string, string> | undefined,
  }
}

function toEntry(entryPath: string, node: AsarNode): AsarEntry {
  if (node.type === 'directory') {
    return { path: entryPath, type: 'directory', size: 0, unpacked: false, executable: false }
  }
  if (node.type === 'symlink') {
    return {
      path: entryPath,
      type: 'symlink',
      size: 0,
      unpacked: false,
      executable: false,
      target: node.target,
    }
  }
  return {
    path: entryPath,
    type: 'file',
    size: node.size,
    unpacked: node.unpacked,
    executable: node.executable,
  }
}

function lookup(files: Record<string, AsarNode>, relativePath: string): AsarNode | undefined {
  const parts = relativePath.split('/')
  let cursor: Record<string, AsarNode> = files
  let node: AsarNode | undefined
  for (const part of parts) {
    const next: AsarNode | undefined = cursor[part]
    if (!next) return undefined
    node = normalizeNode(relativePath, next)
    if (node.type === 'directory') {
      cursor = node.files
    } else if (part !== parts[parts.length - 1]) {
      return undefined
    }
  }
  return node
}

export function normalize(input: string): string {
  return input
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
}

/** Reject absolute paths, `..` segments and drive letters before touching the disk. */
export function assertSafeRelativePath(relativePath: string): string {
  const normalized = normalize(relativePath)
  if (normalized === '') throw new Error('empty path')
  if (/^[a-zA-Z]:/.test(normalized)) throw new Error(`refusing drive-qualified path: ${relativePath}`)
  for (const part of normalized.split('/')) {
    if (part === '..') throw new Error(`refusing path traversal: ${relativePath}`)
  }
  return normalized
}
