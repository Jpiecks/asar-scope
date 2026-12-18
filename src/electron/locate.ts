import { promises as fs } from 'node:fs'
import path from 'node:path'

export interface ElectronTarget {
  /** Absolute path to the archive. */
  archivePath: string
  /** Application directory the archive was found in. */
  root: string
  /** Platform-family the directory layout matched. */
  layout: 'macos' | 'windows' | 'linux'
  /** Sibling `.unpacked` directory, when present. */
  unpackedPath?: string
  /** The binary that would load this archive, if we can see it. */
  executable?: string
}

interface Candidate {
  archivePath: string
  root: string
  layout: ElectronTarget['layout']
  executable?: string
}

const APP_ASAR = 'app.asar'

/**
 * Find the ASAR archive that belongs to a packaged Electron app.
 *
 * Accepts either the archive path itself, an app directory, or a directory that
 * merely *contains* a packaged app (common when inspecting an installer's
 * output tree). Returns `null` when nothing plausible is found.
 */
export async function locate(target: string): Promise<ElectronTarget | null> {
  const resolved = path.resolve(target)
  const stat = await fs.stat(resolved).catch(() => null)
  if (!stat) return null

  if (stat.isFile()) {
    if (path.basename(resolved) === APP_ASAR) return finish(toCandidate(resolved))
    return null
  }

  const candidates = await collect(resolved)
  if (candidates.length === 0) return null
  // Prefer shallower archives: the app itself over anything vendored inside it.
  candidates.sort((a, b) => depth(a.root) - depth(b.root) || a.archivePath.localeCompare(b.archivePath))
  return finish(candidates[0]!)
}

async function finish(candidate: Candidate): Promise<ElectronTarget> {
  const unpackedPath = `${candidate.archivePath}.unpacked`
  const hasUnpacked = await fs.stat(unpackedPath).catch(() => null)
  return {
    archivePath: candidate.archivePath,
    root: candidate.root,
    layout: candidate.layout,
    unpackedPath: hasUnpacked?.isDirectory() ? unpackedPath : undefined,
    executable: candidate.executable,
  }
}

function toCandidate(archivePath: string): Candidate {
  const root = path.dirname(archivePath)
  return { archivePath, root, layout: detectLayout(root) }
}

async function collect(dir: string, depthLimit = 5): Promise<Candidate[]> {
  const found: Candidate[] = []
  const queue: { dir: string; depth: number }[] = [{ dir, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()!
    if (current.depth > depthLimit) continue

    const entries = await fs.readdir(current.dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = path.join(current.dir, entry.name)
      if (entry.isFile() && entry.name === APP_ASAR) {
        found.push({
          archivePath: full,
          root: path.dirname(full),
          layout: detectLayout(path.dirname(full)),
        })
        continue
      }
      if (entry.isDirectory()) {
        if (entry.name === `${APP_ASAR}.unpacked`) continue
        queue.push({ dir: full, depth: current.depth + 1 })
      }
    }
  }

  return found
}

function detectLayout(root: string): Candidate['layout'] {
  const parts = root.split(path.sep).map((p) => p.toLowerCase())
  if (parts.includes('resources') && root.includes('.app')) return 'macos'
  if (parts.includes('resources')) return 'windows'
  return 'linux'
}

function depth(p: string): number {
  return p.split(path.sep).length
}
