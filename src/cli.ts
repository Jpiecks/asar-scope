#!/usr/bin/env node
import path from 'node:path'
import process from 'node:process'

import { AsarArchive } from './asar/archive.js'
import { extract } from './asar/extract.js'
import { audit } from './audit/rules.js'
import { locate } from './electron/locate.js'
import { render, formatBytes, type Format } from './report/render.js'

const USAGE = `asar-scope — static auditor for packaged Electron apps

  asar-scope info    <app|app.asar>          identify the app and summarise the archive
  asar-scope list    <app|app.asar> [-l]     list entries (-l for long: size, flags)
  asar-scope cat     <app|app.asar> <path>   print one file from the archive
  asar-scope extract <app|app.asar> [-o dir] [--filter <substring>]
  asar-scope audit   <app|app.asar> [-f json|markdown] [--fail-on <level>]
  asar-scope diff    <old.asar> <new.asar>   summarise what changed between two builds
  asar-scope locate  <path>                  find an app.asar under a directory

Every command is read-only. Nothing from the archive is executed and no
network requests are made.`

interface Parsed {
  command: string
  target?: string
  rest: string[]
  flags: Record<string, string | boolean>
}

function parseArgs(argv: string[]): Parsed {
  const [command = '', ...tail] = argv
  const rest: string[] = []
  const flags: Record<string, string | boolean> = {}

  for (let i = 0; i < tail.length; i += 1) {
    const token = tail[i]!
    if (token === '-o' || token === '--out') {
      flags.out = tail[++i] ?? ''
    } else if (token === '-f' || token === '--format') {
      flags.format = tail[++i] ?? ''
    } else if (token === '--filter') {
      flags.filter = tail[++i] ?? ''
    } else if (token === '--fail-on') {
      flags['fail-on'] = tail[++i] ?? ''
    } else if (token === '--max-total') {
      flags['max-total'] = tail[++i] ?? ''
    } else if (token === '-l' || token === '--long') {
      flags.long = true
    } else if (token === '--app-only') {
      flags['app-only'] = true
    } else if (token.startsWith('-')) {
      throw new Error(`unknown flag: ${token}`)
    } else {
      rest.push(token)
    }
  }

  return { command, target: rest.shift(), rest, flags }
}

async function openAt(target: string): Promise<AsarArchive> {
  const located = await locate(target)
  if (!located) throw new Error(`no app.asar found at or under ${path.resolve(target)}`)
  return AsarArchive.open(located.archivePath)
}

function readFlag(flags: Parsed['flags'], name: string): string | undefined {
  const value = flags[name]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Findings inside a dependency tree say nothing about the app under review. */
function isVendored(detail: string): boolean {
  return /(^|[\s(])node_modules[\\/]/.test(detail)
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    console.log(USAGE)
    return 0
  }

  const { command, target, rest, flags } = parseArgs(argv)

  if (command === 'locate') {
    if (!target) throw new Error('locate needs a path')
    const located = await locate(target)
    if (!located) {
      console.error('no app.asar found')
      return 1
    }
    console.log(JSON.stringify(located, null, 2))
    return 0
  }

  if (command === 'diff') {
    const second = rest[0]
    if (!target || !second) throw new Error('diff needs two archives')
    const { diff } = await import('./diff/compare.js')
    const a = await AsarArchive.open(target)
    const b = await AsarArchive.open(second)
    try {
      const result = await diff(a, b)
      console.log(`added     ${result.added.length}`)
      for (const entry of result.added.slice(0, 20)) console.log(`  + ${entry.path}`)
      console.log(`removed   ${result.removed.length}`)
      for (const entry of result.removed.slice(0, 20)) console.log(`  - ${entry.path}`)
      console.log(`changed   ${result.changed.length}`)
      for (const entry of result.changed.slice(0, 20)) {
        console.log(`  ~ ${entry.path}  ${formatBytes(entry.before)} -> ${formatBytes(entry.after)}`)
      }
      return 0
    } finally {
      await a.close()
      await b.close()
    }
  }

  if (!target) throw new Error(`${command} needs a target (app directory or app.asar)`)
  const appOnly = flags['app-only'] === true
  const archive = await openAt(target)

  try {
    switch (command) {
      case 'list': {
        const long = flags.long === true
        for (const entry of archive.list()) {
          if (!long && entry.type === 'directory') continue
          if (!long) {
            console.log(entry.path)
            continue
          }
          const tag =
            entry.type === 'directory' ? 'd' : entry.type === 'symlink' ? 'l' : entry.unpacked ? 'u' : '-'
          console.log(`${tag} ${String(entry.size).padStart(10)}  ${entry.path}`)
        }
        return 0
      }

      case 'cat': {
        const wanted = rest[0]
        if (!wanted) throw new Error('cat needs an in-archive path')
        process.stdout.write(await archive.read(wanted))
        return 0
      }

      case 'extract': {
        const outDir = readFlag(flags, 'out') ?? path.join(process.cwd(), '.asar-scope', 'extracted')
        const needle = readFlag(flags, 'filter')
        const maxTotalRaw = readFlag(flags, 'max-total')
        const maxTotal = maxTotalRaw ? Number(maxTotalRaw) : undefined
        const result = await extract(archive, {
          outDir,
          ...(needle ? { filter: (entry) => entry.path.includes(needle) } : {}),
          ...(maxTotal !== undefined && Number.isFinite(maxTotal) ? { maxTotalBytes: maxTotal } : {}),
        })
        console.log(`wrote ${result.written.length} files to ${result.outDir}`)
        if (result.skipped.length > 0) {
          console.log(`skipped ${result.skipped.length}:`)
          for (const skip of result.skipped.slice(0, 10)) console.log(`  ${skip.path} — ${skip.reason}`)
        }
        return 0
      }

      case 'audit': {
        const report = await audit(archive, appOnly ? { ignore: ['shell-exec', 'dynamic-code-eval'] } : {})
        const filtered = appOnly
          ? { ...report, findings: report.findings.filter((f) => !isVendored(f.detail)) }
          : report
        const raw = readFlag(flags, 'format') ?? 'text'
        const format: Format = raw === 'json' ? 'json' : raw === 'md' || raw === 'markdown' ? 'markdown' : 'text'
        process.stdout.write(`${render(filtered, format)}\n`)

        const threshold = readFlag(flags, 'fail-on')
        if (!threshold) return 0
        const weight: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3 }
        const limit = weight[threshold]
        if (limit === undefined) throw new Error('--fail-on must be info|low|medium|high')
        return filtered.findings.some((finding) => weight[finding.severity]! >= limit) ? 2 : 0
      }

      case 'info': {
        const report = await audit(archive, { ignore: ['network-endpoints'] })
        const pkg = report.package
        console.log(`archive   ${report.archivePath}`)
        if (pkg) {
          console.log(`app       ${pkg.name ?? '?'}${pkg.version ? ` @ ${pkg.version}` : ''}`)
          console.log(`main      ${pkg.main ?? '?'}`)
          console.log(`license   ${pkg.license ?? '?'}`)
          console.log(`deps      ${pkg.dependencyCount}`)
          console.log(`scripts   ${Object.keys(pkg.scripts).join(', ') || '(none)'}`)
        }
        console.log(`files     ${report.fileCount} (${report.unpackedCount} unpacked)`)
        console.log(`payload   ${formatBytes(report.totalBytes)}`)
        console.log(`findings  ${report.findings.length}`)
        return 0
      }

      default:
        console.error(`unknown command: ${command}\n`)
        console.error(USAGE)
        return 1
    }
  } finally {
    await archive.close()
  }
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    // `asar-scope list | head` is a normal thing to do; don't treat it as a crash.
    if (isBrokenPipe(error)) {
      process.exit(0)
    }
    const message = error instanceof Error ? error.message : String(error)
    console.error(`asar-scope: ${message}`)
    if (process.env.ASAR_SCOPE_DEBUG === '1' && error instanceof Error && error.stack) {
      console.error(error.stack)
    }
    process.exitCode = 1
  })

function isBrokenPipe(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'EPIPE'
  )
}
