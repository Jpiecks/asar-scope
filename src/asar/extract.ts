import { promises as fs } from 'node:fs'
import path from 'node:path'

import { AsarArchive, assertSafeRelativePath, type AsarEntry } from './archive.js'

export interface ExtractOptions {
  /** Directory that receives the unpacked tree. Created if missing. */
  outDir: string
  /** Only extract entries whose path matches. */
  filter?: (entry: AsarEntry) => boolean
  /** Refuse to write more than this many bytes in total. */
  maxTotalBytes?: number
  /** Per-file ceiling. Anything larger is skipped and reported. */
  maxFileBytes?: number
}

export interface ExtractResult {
  written: string[]
  skipped: { path: string; reason: string }[]
  bytes: number
  outDir: string
}

const DEFAULT_MAX_TOTAL = 512 * 1024 * 1024
const DEFAULT_MAX_FILE = 64 * 1024 * 1024

/**
 * Materialise an archive on disk.
 *
 * Every destination path is validated against traversal before it is joined,
 * and nothing is ever written outside `outDir`.
 */
export async function extract(
  archive: AsarArchive,
  options: ExtractOptions,
): Promise<ExtractResult> {
  const outDir = path.resolve(options.outDir)
  const root = path.join(outDir, 'app')
  const maxTotal = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL
  const maxFile = options.maxFileBytes ?? DEFAULT_MAX_FILE

  await fs.mkdir(root, { recursive: true })

  const written: string[] = []
  const skipped: { path: string; reason: string }[] = []
  let bytes = 0

  for (const entry of archive.list()) {
    if (options.filter && !options.filter(entry)) continue

    if (entry.type === 'directory') {
      await fs.mkdir(path.join(root, ...entry.path.split('/')), { recursive: true })
      continue
    }

    if (entry.type === 'symlink') {
      skipped.push({ path: entry.path, reason: 'symlink (not followed)' })
      continue
    }

    if (entry.size > maxFile) {
      skipped.push({ path: entry.path, reason: `larger than per-file limit (${entry.size} bytes)` })
      continue
    }
    if (bytes + entry.size > maxTotal) {
      skipped.push({ path: entry.path, reason: `exceeds total extraction budget` })
      continue
    }

    const safe = assertSafeRelativePath(entry.path)
    const destination = path.join(root, ...safe.split('/'))
    if (!destination.startsWith(root + path.sep)) {
      skipped.push({ path: entry.path, reason: 'resolves outside output directory' })
      continue
    }

    const data = await archive.readEntry(entry)
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.writeFile(destination, data)
    if (entry.executable) {
      await fs.chmod(destination, 0o755).catch(() => undefined)
    }
    written.push(entry.path)
    bytes += data.length
  }

  return { written, skipped, bytes, outDir: root }
}
