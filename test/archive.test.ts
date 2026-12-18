import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AsarArchive, assertSafeRelativePath } from '../src/asar/archive.js'
import { writeAsar } from './fixture.js'

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wmirage-archive-'))
}

const APP_FILES = [
  { path: 'package.json', content: JSON.stringify({ name: 'demo', version: '1.0.0', main: 'main.js' }) },
  { path: 'main.js', content: 'console.log("hello")' },
  { path: 'lib/util.js', content: 'export const x = 1 // odd length to force padding' },
  { path: 'assets/logo.bin', content: Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]) },
]

test('opens an archive and reports its entries', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'resources', 'app.asar')
  await writeAsar(archivePath, APP_FILES)

  const archive = await AsarArchive.open(archivePath)
  try {
    assert.equal(archive.entryCount, APP_FILES.length + 2) // + the `lib` and `assets` directories
    const paths = archive.list().map((e) => e.path)
    assert.deepEqual(
      paths.sort(),
      ['assets', 'assets/logo.bin', 'lib', 'lib/util.js', 'main.js', 'package.json'].sort(),
    )
  } finally {
    await archive.close()
  }
})

test('reads file contents byte-for-byte, including padded tails', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, APP_FILES)

  const archive = await AsarArchive.open(archivePath)
  try {
    assert.equal(await archive.readText('main.js'), 'console.log("hello")')
    assert.equal(
      await archive.readText('lib/util.js'),
      'export const x = 1 // odd length to force padding',
    )
    assert.deepEqual([...(await archive.read('assets/logo.bin'))], [0, 1, 2, 3, 4, 5, 6, 7])
  } finally {
    await archive.close()
  }
})

test('reads unpacked files from the sibling directory', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, [
    ...APP_FILES,
    { path: 'native/addon.node', content: 'native-binary', unpacked: true },
  ])

  const archive = await AsarArchive.open(archivePath)
  try {
    const entry = archive.find('native/addon.node')
    assert.ok(entry)
    assert.equal(entry.unpacked, true)
    assert.equal(await archive.readText('native/addon.node'), 'native-binary')
  } finally {
    await archive.close()
  }
})

test('rejects a file that is not an ASAR archive', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'bogus.asar')
  await fs.writeFile(archivePath, 'this is definitely not an asar')

  await assert.rejects(() => AsarArchive.open(archivePath), /implausible ASAR index size|truncated/i)
})

test('refuses an implausible index length instead of allocating it', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'hostile.asar')
  const header = Buffer.alloc(8)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(0x7fffffff, 4)
  await fs.writeFile(archivePath, header)

  await assert.rejects(() => AsarArchive.open(archivePath), /implausible ASAR index size/)
})

test('missing paths return undefined rather than throwing', async () => {
  const dir = await tmpDir()
  const archivePath = path.join(dir, 'app.asar')
  await writeAsar(archivePath, APP_FILES)

  const archive = await AsarArchive.open(archivePath)
  try {
    assert.equal(archive.find('nope.js'), undefined)
    await assert.rejects(() => archive.read('nope.js'), /not in archive/)
  } finally {
    await archive.close()
  }
})

test('path guard blocks traversal, absolute paths and drive letters', () => {
  assert.equal(assertSafeRelativePath('./lib/util.js'), 'lib/util.js')
  assert.equal(assertSafeRelativePath('lib//util.js'), 'lib/util.js')
  assert.throws(() => assertSafeRelativePath('../../etc/passwd'), /traversal/)
  assert.throws(() => assertSafeRelativePath('C:/Windows/System32/evil.dll'), /drive-qualified/)
  assert.throws(() => assertSafeRelativePath(''), /empty/)
})
