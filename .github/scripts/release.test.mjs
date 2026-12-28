import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkChanges,
  checkPreviousRelease,
  createReleases,
  filters,
  publishArgs,
  verify,
} from './release.mjs'

const pkg = { name: '@example/docs', version: '1.0.0' }
const next = { ...pkg, version: '1.0.1' }
const file = 'packages/docs/package.json'
const write = (path, data) => writeFileSync(path, JSON.stringify(data))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

function commit() {
  git('add', '.')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'test'
  )
  return git('rev-parse', 'HEAD')
}

function fixture(t) {
  const root = process.cwd()
  const temp = mkdtempSync(join(tmpdir(), 'release-'))
  process.chdir(temp)
  t.after(() => {
    process.chdir(root)
    rmSync(temp, { recursive: true, force: true })
  })
  git('init', '-q')
  mkdirSync('packages/docs', { recursive: true })
  mkdirSync('.changeset')
  write(file, pkg)
  return commit()
}

function release(t) {
  const base = fixture(t)
  write(file, next)
  writeFileSync(
    'packages/docs/CHANGELOG.md',
    '# Changelog\n\n## 1.0.1\n\nNew notes\n\n## 1.0.0\n\nOld notes'
  )
  write('.changeset/release.json', {
    base,
    releases: [
      { name: pkg.name, currentVersion: pkg.version, newVersion: next.version },
    ],
  })
  commit()
  return base
}

test('planning includes dependencies and rejects arbitrary selectors', () => {
  const packages = new Set(['iso-dns', '@example/docs'])
  assert.deepEqual(filters('all', packages), [])
  assert.deepEqual(filters('iso-dns, @example/docs', packages), [
    '--filter',
    'iso-dns...',
    '--filter',
    '@example/docs...',
  ])
  for (const input of ['', '*', '!iso-dns', 'iso-dns...', 'unknown'])
    assert.throws(() => filters(input, packages))
})

test('source changes require a matching intent, including explicit declines', async (t) => {
  const base = fixture(t)
  writeFileSync('packages/docs/index.ts', 'export const a = 1')
  writeFileSync(
    '.changeset/change.md',
    '---\n"other": minor\n---\nOther change'
  )
  commit()
  await assert.rejects(checkChanges(base), /pnpm change @example\/docs/)
  writeFileSync(
    '.changeset/change.md',
    '---\n"@example/docs": none\n---\nInternal'
  )
  commit()
  await checkChanges(base)
})

test('publication uses only the reviewed names and waits for availability', async (t) => {
  const base = release(t)
  await assert.rejects(checkChanges(base, false), /pnpm-release/)
  const selected = await checkChanges(base, true)
  assert.deepEqual(selected, [
    { name: pkg.name, tag: 'docs-v1.0.1', notes: 'New notes' },
  ])
  assert.deepEqual(publishArgs(selected), [
    '-r',
    '--filter',
    pkg.name,
    '--fail-if-no-match',
    'publish',
    '--access=public',
    '--publish-wait-timeout=300000',
    '--report-summary',
  ])
})

test('rejects stale plans, additional files and manifest edits', (t) => {
  const base = release(t)
  assert.throws(() => verify('stale'), /Main changed/)
  writeFileSync('packages/docs/index.ts', 'extra')
  commit()
  assert.throws(() => verify(base), /Unexpected file/)
  write(file, { ...next, scripts: { prepack: 'unexpected' } })
  commit()
  assert.throws(() => verify(base), /Unexpected manifest/)
})

test('GitHub releases use the merge SHA and can be retried', async (t) => {
  const base = release(t)
  const sha = git('rev-parse', 'HEAD')
  const created = []
  const repos = {
    getReleaseByTag() {
      if (!created.length)
        throw Object.assign(new Error('missing'), { status: 404 })
      return { data: created[0] }
    },
    createRelease(data) {
      created.push(data)
      return { data }
    },
  }
  const core = { summary: { addRaw: () => undefined, write: () => undefined } }
  await assert.rejects(
    checkPreviousRelease({ rest: { repos } }, {}),
    /Finish the previous Release/
  )
  for (let i = 0; i < 2; i++)
    await createReleases({ rest: { repos } }, {}, base, sha, core)
  await checkPreviousRelease({ rest: { repos } }, {})
  assert.deepEqual(created, [
    {
      tag_name: 'docs-v1.0.1',
      name: 'docs-v1.0.1',
      target_commitish: sha,
      body: 'New notes',
    },
  ])
})
