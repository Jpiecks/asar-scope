import { createHash } from 'node:crypto'

import type { AsarArchive, AsarEntry } from '../asar/archive.js'

export interface ChangedEntry {
  path: string
  before: number
  after: number
  beforeHash: string
  afterHash: string
}

export interface DiffResult {
  added: AsarEntry[]
  removed: AsarEntry[]
  changed: ChangedEntry[]
  unchanged: number
}

const MAX_HASH_BYTES = 32 * 1024 * 1024

/**
 * Compare two builds of the same app.
 *
 * Files whose size differs are compared by size only; files of equal size are
 * hashed so a reprinted build with identical lengths still shows up. Anything
 * above MAX_HASH_BYTES is reported on size alone to keep memory flat.
 */
export async function diff(a: AsarArchive, b: AsarArchive): Promise<DiffResult> {
  const before = new Map(a.list().filter((e) => e.type === 'file').map((e) => [e.path, e]))
  const after = new Map(b.list().filter((e) => e.type === 'file').map((e) => [e.path, e]))

  const added: AsarEntry[] = []
  const removed: AsarEntry[] = []
  const changed: ChangedEntry[] = []
  let unchanged = 0

  for (const [entryPath, entry] of after) {
    if (!before.has(entryPath)) added.push(entry)
  }

  for (const [entryPath, entry] of before) {
    const next = after.get(entryPath)
    if (!next) {
      removed.push(entry)
      continue
    }
    if (next.size !== entry.size) {
      changed.push({
        path: entryPath,
        before: entry.size,
        after: next.size,
        beforeHash: '',
        afterHash: '',
      })
      continue
    }
    if (entry.size === 0 || entry.size > MAX_HASH_BYTES) {
      unchanged += 1
      continue
    }
    const [hashBefore, hashAfter] = await Promise.all([hash(a, entry), hash(b, next)])
    if (hashBefore === hashAfter) {
      unchanged += 1
    } else {
      changed.push({
        path: entryPath,
        before: entry.size,
        after: next.size,
        beforeHash: hashBefore,
        afterHash: hashAfter,
      })
    }
  }

  return {
    added: added.sort(byPath),
    removed: removed.sort(byPath),
    changed: changed.sort((x, y) => x.path.localeCompare(y.path)),
    unchanged,
  }
}

async function hash(archive: AsarArchive, entry: AsarEntry): Promise<string> {
  const data = await archive.readEntry(entry)
  return createHash('sha256').update(data).digest('hex').slice(0, 16)
}

function byPath(x: AsarEntry, y: AsarEntry): number {
  return x.path.localeCompare(y.path)
}
