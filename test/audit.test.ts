import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AsarArchive } from '../src/asar/archive.js'
import { extract } from '../src/asar/extract.js'
import { audit } from '../src/audit/rules.js'
import { writeAsar, type FixtureFile } from './fixture.js'

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wmirage-audit-'))
}

const BENIGN: FixtureFile[] = [
  {
    path: 'package.json',
    content: JSON.stringify({
      name: 'clean-app',
      version: '2.1.0',
      main: 'main.js',
      license: 'MIT',
      dependencies: { a: '^1.0.0', b: '^2.0.0' },
      scripts: { start: 'electron .' },
    }),
  },
  { path: 'main.js', content: 'export const boot = () => 42;' },
]

test('clean app produces no high or medium findings', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, BENIGN)

  const archive = await AsarArchive.open(archivePath)
  try {
    const report = await audit(archive)
    const nasty = report.findings.filter((f) => f.severity === 'high' || f.severity === 'medium')
    assert.deepEqual(nasty, [])
    assert.equal(report.package?.name, 'clean-app')
    assert.equal(report.package?.dependencyCount, 2)
  } finally {
    await archive.close()
  }
})

test('flags runtime eval, child processes and embedded base64', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, [
    ...BENIGN,
    {
      path: 'lib/loader.js',
      content: [
        'const cp = require("child_process")',
        'cp.execSync("whoami")',
        'eval(Buffer.from(BLOB, "base64").toString())',
        `const BLOB = "${'A'.repeat(700)}"`,
      ].join('\n'),
    },
  ])

  const archive = await AsarArchive.open(archivePath)
  try {
    const report = await audit(archive)
    const ids = report.findings.map((f) => f.id)
    assert.ok(ids.includes('shell-exec'), 'expected shell-exec')
    assert.ok(ids.includes('dynamic-code-eval'), 'expected dynamic-code-eval')
    assert.ok(ids.includes('payload-in-base64'), 'expected payload-in-base64')

    const shell = report.findings.find((f) => f.id === 'shell-exec')
    assert.equal(shell?.severity, 'high')
    assert.ok(shell?.detail.includes('lib/loader.js'))

    // highest severity first
    assert.equal(report.findings[0]?.severity, 'high')
  } finally {
    await archive.close()
  }
})

test('rules can be ignored', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, [
    ...BENIGN,
    { path: 'x.js', content: 'require("child_process").exec("id")' },
  ])

  const archive = await AsarArchive.open(archivePath)
  try {
    const report = await audit(archive, { ignore: ['shell-exec'] })
    assert.equal(report.findings.some((f) => f.id === 'shell-exec'), false)
  } finally {
    await archive.close()
  }
})

test('extract writes files and never escapes the output directory', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, [
    ...BENIGN,
    { path: 'nested/deep/thing.txt', content: 'deep' },
  ])

  const archive = await AsarArchive.open(archivePath)
  const out = path.join(dir, 'out')
  try {
    const result = await extract(archive, { outDir: out })
    assert.ok(result.written.includes('nested/deep/thing.txt'))
    const written = path.join(result.outDir, 'nested', 'deep', 'thing.txt')
    assert.equal(await fs.readFile(written, 'utf8'), 'deep')

    // Everything produced stays under outDir.
    const real = path.resolve(out)
    for (const entry of result.written) {
      const abs = path.resolve(result.outDir, ...entry.split('/'))
      assert.ok(abs.startsWith(real + path.sep), `${entry} escaped the output dir`)
    }
  } finally {
    await archive.close()
  }
})

test('extract skips files above the size budget', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, [
    { path: 'small.txt', content: 'ok' },
    { path: 'big.txt', content: 'x'.repeat(4096) },
  ])

  const archive = await AsarArchive.open(archivePath)
  try {
    const result = await extract(archive, { outDir: path.join(dir, 'out'), maxFileBytes: 1024 })
    assert.ok(result.written.includes('small.txt'))
    assert.ok(result.skipped.some((s) => s.path === 'big.txt'))
  } finally {
    await archive.close()
  }
})
