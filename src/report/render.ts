import type { AuditReport, Finding } from '../audit/rules.js'

export type Format = 'text' | 'json' | 'markdown'

export function render(report: AuditReport, format: Format = 'text'): string {
  switch (format) {
    case 'json':
      return JSON.stringify(report, null, 2)
    case 'markdown':
      return markdown(report)
    default:
      return text(report)
  }
}

const ANSI = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  bold: '\u001b[1m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  green: '\u001b[32m',
}

const useColor = (): boolean =>
  process.stdout.isTTY === true && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb'

const c = (code: string, s: string): string => (useColor() ? `${code}${s}${ANSI.reset}` : s)

export function text(report: AuditReport): string {
  const out: string[] = []
  const pkg = report.package

  out.push('')
  out.push(`${c(ANSI.bold, 'wand-mirage')} ${c(ANSI.dim, '// static ASAR audit')}`)
  out.push(`${c(ANSI.dim, report.archivePath)}`)
  out.push('')

  if (pkg) {
    out.push(`  ${c(ANSI.dim, 'app      ')} ${pkg.name ?? '?'}${pkg.version ? ` @ ${pkg.version}` : ''}`)
    if (pkg.description) out.push(`  ${c(ANSI.dim, 'about    ')} ${pkg.description}`)
    if (pkg.license) out.push(`  ${c(ANSI.dim, 'license  ')} ${pkg.license}`)
    out.push(`  ${c(ANSI.dim, 'main     ')} ${pkg.main ?? '?'}`)
    out.push(`  ${c(ANSI.dim, 'deps     ')} ${pkg.dependencyCount}`)
    out.push('')
  }

  out.push(
    `  ${c(ANSI.dim, 'entries  ')} ${report.fileCount} files, ${report.symlinkCount} symlinks, ${report.unpackedCount} unpacked`,
  )
  out.push(`  ${c(ANSI.dim, 'size     ')} ${formatBytes(report.totalBytes)} payload, ${formatBytes(report.indexBytes)} index`)
  out.push('')

  if (report.largest.length > 0) {
    out.push(`  ${c(ANSI.dim, 'largest:')}`)
    for (const entry of report.largest.slice(0, 5)) {
      out.push(`    ${formatBytes(entry.size).padStart(10)}  ${entry.path}`)
    }
    out.push('')
  }

  if (report.findings.length === 0) {
    out.push(`  ${c(ANSI.green, 'no findings')}`)
  } else {
    out.push(`  ${c(ANSI.dim, 'findings:')} ${report.findings.length}`)
    for (const finding of report.findings) {
      out.push('')
      out.push(`  ${badge(finding.severity)} ${c(ANSI.bold, finding.title)} ${c(ANSI.dim, `[${finding.id}]`)}`)
      out.push(`     ${finding.detail}`)
      for (const line of finding.evidence) {
        out.push(`     ${c(ANSI.dim, '|')} ${truncate(line, 110)}`)
      }
    }
  }

  out.push('')
  out.push(c(ANSI.dim, `  generated ${report.generatedAt}`))
  out.push('')
  return out.join('\n')
}

function badge(severity: Finding['severity']): string {
  switch (severity) {
    case 'high':
      return c(ANSI.red, '[HIGH]')
    case 'medium':
      return c(ANSI.yellow, '[MED ]')
    case 'low':
      return c(ANSI.cyan, '[LOW ]')
    default:
      return c(ANSI.dim, '[INFO]')
  }
}

export function markdown(report: AuditReport): string {
  const lines: string[] = []
  const pkg = report.package

  lines.push(`# wand-mirage report`, '')
  lines.push(`- archive: \`${report.archivePath}\``)
  if (pkg) {
    lines.push(`- app: **${pkg.name ?? '?'}**${pkg.version ? ` \`${pkg.version}\`` : ''}`)
    if (pkg.license) lines.push(`- license: ${pkg.license}`)
    lines.push(`- dependencies: ${pkg.dependencyCount}`)
  }
  lines.push(`- files: ${report.fileCount} (${report.unpackedCount} unpacked)`)
  lines.push(`- payload: ${formatBytes(report.totalBytes)}`)
  lines.push(`- generated: ${report.generatedAt}`, '')

  lines.push(`## Findings`, '')
  if (report.findings.length === 0) {
    lines.push('No findings.')
  } else {
    lines.push('| severity | rule | detail |', '| --- | --- | --- |')
    for (const f of report.findings) {
      lines.push(`| ${f.severity} | \`${f.id}\` | ${escapeCell(f.detail)} |`)
    }
    for (const f of report.findings.filter((x) => x.evidence.length > 0)) {
      lines.push('', `<details><summary>${f.id}</summary>`, '')
      lines.push('```')
      for (const line of f.evidence) lines.push(truncate(line, 200))
      lines.push('```', '</details>')
    }
  }
  lines.push('')
  return lines.join('\n')
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|')
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`
}
