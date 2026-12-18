import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AsarArchive } from '../src/asar/archive.js'
import { audit } from '../src/audit/rules.js'
import { diff } from '../src/diff/compare.js'
import { locate } from '../src/electron/locate.js'
import { render } from '../src/report/render.js'
import { writeAsar } from './fixture.js'

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wmirage-misc-'))
}

test('diff reports added, removed, changed and unchanged files', async () => {
  const dir = await tmpDir()
  const a = path.join(dir, 'a.asar')
  const b = path.join(dir, 'b.asar')

  await writeAsar(a, [
    { path: 'keep.js', content: 'same' },
    { path: 'gone.js', content: 'bye' },
    { path: 'edit.js', content: 'vvvv' },
  ])
  await writeAsar(b, [
    { path: 'keep.js', content: 'same' },
    { path: 'edit.js', content: 'wwww' },
    { path: 'fresh.js', content: 'new' },
  ])

  const left = await AsarArchive.open(a)
  const right = await AsarArchive.open(b)
  try {
    const result = await diff(left, right)
    assert.deepEqual(result.added.map((e) => e.path), ['fresh.js'])
    assert.deepEqual(result.removed.map((e) => e.path), ['gone.js'])
    assert.deepEqual(result.changed.map((e) => e.path), ['edit.js'])
    assert.equal(result.unchanged, 1)
  } finally {
    await left.close()
    await right.close()
  }
})

test('locate finds app.asar inside a packaged app tree', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'Demo', 'resources', 'app.asar')
  await writeAsar(archivePath, [{ path: 'main.js', content: '1' }])

  const fromRoot = await locate(dir)
  assert.ok(fromRoot)
  assert.equal(path.resolve(fromRoot.archivePath), path.resolve(archivePath))

  const direct = await locate(archivePath)
  assert.ok(direct)
  assert.equal(path.resolve(direct.archivePath), path.resolve(archivePath))

  assert.equal(await locate(path.join(dir, 'does-not-exist')), null)
})

test('locate reports the unpacked sibling when present', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'App', 'resources', 'app.asar')
  await writeAsar(archivePath, [
    { path: 'main.js', content: '1' },
    { path: 'native.node', content: 'bin', unpacked: true },
  ])

  const found = await locate(dir)
  assert.ok(found?.unpackedPath)
  assert.ok(found.unpackedPath.endsWith('app.asar.unpacked'))
})

test('render produces valid json and markdown', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, [
    { path: 'package.json', content: JSON.stringify({ name: 'rendered' }) },
    { path: 'bad.js', content: 'eval("1")' },
  ])

  const archive = await AsarArchive.open(archivePath)
  try {
    const report = await audit(archive)
    const json = JSON.parse(render(report, 'json')) as { findings: unknown[] }
    assert.ok(Array.isArray(json.findings))
    assert.ok(json.findings.length > 0)

    const md = render(report, 'markdown')
    assert.ok(md.startsWith('# wand-mirage report'))
    assert.ok(md.includes('`dynamic-code-eval`'))
  } finally {
    await archive.close()
  }
})
