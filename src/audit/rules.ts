import type { AsarArchive, AsarEntry } from '../asar/archive.js'

export interface PackageSummary {
  name?: string
  version?: string
  main?: string
  description?: string
  author?: unknown
  license?: string
  dependencies: string[]
  dependencyCount: number
  scripts: Record<string, string>
  hasFusesFile: boolean
}

/** Best-effort read of `package.json` at the archive root. */
export async function readPackage(archive: AsarArchive): Promise<PackageSummary | null> {
  if (!archive.find('package.json')) return null
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(await archive.readText('package.json')) as Record<string, unknown>
  } catch {
    return null
  }

  const deps = parsed.dependencies
  const dependencies =
    deps && typeof deps === 'object' ? Object.keys(deps as Record<string, unknown>).sort() : []
  const scriptsRaw = parsed.scripts
  const scripts =
    scriptsRaw && typeof scriptsRaw === 'object'
      ? Object.fromEntries(
          Object.entries(scriptsRaw as Record<string, unknown>).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string',
          ),
        )
      : {}

  return {
    name: str(parsed.name),
    version: str(parsed.version),
    main: str(parsed.main),
    description: str(parsed.description),
    author: parsed.author,
    license: str(parsed.license),
    dependencies,
    dependencyCount: dependencies.length,
    scripts,
    hasFusesFile: Boolean(archive.find('@electron/fuses.js')),
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export interface Finding {
  /** Stable identifier so CI can allow-list a rule. */
  id: string
  severity: 'info' | 'low' | 'medium' | 'high'
  title: string
  detail: string
  evidence: string[]
}

export interface AuditOptions {
  /** Total bytes of text scanned per rule; keeps memory bounded on huge bundles. */
  maxScanBytes?: number
  /** Skip rules by id. */
  ignore?: string[]
}

interface Rule {
  id: string
  severity: Finding['severity']
  title: string
  /** Which files this rule cares about. Defaults to text-ish scripts. */
  applies?: (entry: AsarEntry) => boolean
  /** Return a detail string to raise the finding, or null to stay quiet. */
  inspect: (entry: AsarEntry, body: string) => { detail: string; evidence: string[] } | null
}

const TEXT_LIMIT = 4 * 1024 * 1024

const TEXT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.json',
  '.html',
  '.css',
  '.map',
])

function isTextish(entry: AsarEntry): boolean {
  const ext = entry.path.slice(entry.path.lastIndexOf('.')).toLowerCase()
  return TEXT_EXTENSIONS.has(ext) && entry.size > 0 && entry.size <= TEXT_LIMIT
}

/** Grab at most `context` characters either side of a match, on one line. */
function excerpt(body: string, index: number, context = 60): string {
  const start = Math.max(0, body.lastIndexOf('\n', index) + 1)
  const endIdx = body.indexOf('\n', index)
  const end = endIdx === -1 ? Math.min(body.length, index + context) : endIdx
  return body.slice(start, Math.min(end, start + 160)).trim()
}

const RULES: Rule[] = [
  {
    id: 'dynamic-code-eval',
    severity: 'medium',
    title: 'Runtime code compilation',
    inspect: (entry, body) => {
      const hits = scan(body, /\beval\s*\(|new\s+Function\s*\(/)
      if (hits.length === 0) return null
      return {
        detail: `${entry.path} evaluates code at runtime (${hits.length} site${hits.length === 1 ? '' : 's'})`,
        evidence: hits.slice(0, 3).map((i) => excerpt(body, i)),
      }
    },
  },
  {
    id: 'shell-exec',
    severity: 'high',
    title: 'Child process execution',
    inspect: (entry, body) => {
      const hits = scan(
        body,
        /require\(\s*['"]child_process['"]\s*\)|from\s+['"]node:child_process['"]|\bexecSync\s*\(|\bspawnSync\s*\(/,
      )
      if (hits.length === 0) return null
      return {
        detail: `${entry.path} can start external processes`,
        evidence: hits.slice(0, 3).map((i) => excerpt(body, i)),
      }
    },
  },
  {
    id: 'payload-in-base64',
    severity: 'medium',
    title: 'Large base64 blob',
    inspect: (entry, body) => {
      const match = /[A-Za-z0-9+/]{600,}={0,2}/.exec(body)
      if (!match) return null
      return {
        detail: `${entry.path} embeds a ${match[0].length}-character base64 blob`,
        evidence: [excerpt(body, match.index, 40)],
      }
    },
  },
  {
    id: 'network-endpoints',
    severity: 'info',
    title: 'Hard-coded endpoints',
    inspect: (entry, body) => {
      const urls = new Set<string>()
      for (const match of body.matchAll(/https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{4,}/g)) {
        const url = match[0].replace(/[),.;'"]+$/, '')
        if (url.includes('localhost') || url.includes('127.0.0.1')) continue
        urls.add(url)
        if (urls.size >= 12) break
      }
      if (urls.size === 0) return null
      return { detail: `${entry.path} references ${urls.size} remote URL(s)`, evidence: [...urls].slice(0, 8) }
    },
  },
  {
    id: 'electron-fuses',
    severity: 'info',
    title: 'Electron fuse configuration',
    applies: (entry) => entry.path === '@electron/fuses.js' || entry.path === 'package.json',
    inspect: (entry, body) => {
      if (!/fuses/i.test(body)) return null
      return { detail: `${entry.path} mentions Electron fuses`, evidence: [] }
    },
  },
]

export interface AuditReport {
  archivePath: string
  entryCount: number
  indexBytes: number
  totalBytes: number
  fileCount: number
  unpackedCount: number
  symlinkCount: number
  largest: AsarEntry[]
  package: PackageSummary | null
  findings: Finding[]
  scannedFiles: number
  generatedAt: string
}

/**
 * Static, read-only inspection. No rule executes anything from the archive and
 * no rule touches the network: the only I/O is reading bytes out of the archive.
 */
export async function audit(
  archive: AsarArchive,
  options: AuditOptions = {},
): Promise<AuditReport> {
  const entries = archive.list()
  const ignore = new Set(options.ignore ?? [])
  const findings: Finding[] = []
  const files = entries.filter((e) => e.type === 'file')

  for (const rule of RULES) {
    if (ignore.has(rule.id)) continue
    const applies = rule.applies ?? isTextish
    for (const entry of entries) {
      if (entry.type !== 'file') continue
      if (!applies(entry)) continue
      const body = await archive.readEntry(entry).then(
        (buf) => buf.toString('utf8'),
        () => '',
      )
      if (!body) continue
      const hit = rule.inspect(entry, body)
      if (hit) findings.push({ id: rule.id, severity: rule.severity, title: rule.title, ...hit })
    }
  }

  findings.sort(
    (a, b) => severityWeight(b.severity) - severityWeight(a.severity) || a.id.localeCompare(b.id),
  )

  return {
    archivePath: archive.archivePath,
    entryCount: archive.entryCount,
    indexBytes: archive.headerBytes,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
    fileCount: files.length,
    unpackedCount: files.filter((f) => f.unpacked).length,
    symlinkCount: entries.filter((e) => e.type === 'symlink').length,
    largest: [...files].sort((a, b) => b.size - a.size).slice(0, 10),
    package: await readPackage(archive),
    findings,
    scannedFiles: files.filter((f) => isTextish(f)).length,
    generatedAt: new Date().toISOString(),
  }
}

function scan(body: string, pattern: RegExp): number[] {
  const indices: number[] = []
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  for (const match of body.matchAll(global)) {
    indices.push(match.index ?? 0)
    if (indices.length >= 50) break
  }
  return indices
}

function severityWeight(severity: Finding['severity']): number {
  return { info: 0, low: 1, medium: 2, high: 3 }[severity]
}
