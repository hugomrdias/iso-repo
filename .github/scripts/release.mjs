import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

const planFile = '.changeset/release.json'
const read = (file) => readFileSync(file, 'utf8')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const changed = (base) =>
  git('diff', '--no-renames', '--name-only', '-z', base, 'HEAD')
    .split('\0')
    .filter(Boolean)

function workspace() {
  const packages = new Map()
  for (const dir of readdirSync('packages')) {
    const file = `packages/${dir}/package.json`
    if (!existsSync(file)) continue
    const pkg = JSON.parse(read(file))
    if (!pkg.private) packages.set(pkg.name, { dir, pkg })
  }
  return packages
}

export function filters(input, packages) {
  const names = input.trim().split(/[\s,]+/)
  if (names.length === 1 && names[0] === 'all') return []
  for (const name of names) {
    if (!packages.has(name)) throw new Error(`Unknown package: ${name}`)
  }
  // Include pending workspace dependencies, even for compatible updates.
  return names.flatMap((name) => ['--filter', `${name}...`])
}

// A new plan must not replace a partially published batch. GitHub releases
// are written only after pnpm has confirmed every package on the registry.
export async function checkPreviousRelease(github, repo) {
  if (!existsSync(planFile)) return
  const packages = workspace()
  for (const { name, newVersion } of JSON.parse(read(planFile)).releases) {
    const tag = `${packages.get(name).dir}-v${newVersion}`
    try {
      await github.rest.repos.getReleaseByTag({ ...repo, tag })
    } catch (error) {
      if (error.status !== 404) throw error
      throw new Error(
        `Missing ${tag}. Finish the previous Release run before preparing another.`,
        { cause: error }
      )
    }
  }
}

export function prepare(input) {
  const packages = workspace()
  const args = [...filters(input, packages), 'version', '-r', '--json']
  const releases = JSON.parse(execFileSync('pnpm', args, { encoding: 'utf8' }))
  if (!releases.length)
    throw new Error('No pending releases for this selection')
  const plan = { base: git('rev-parse', 'HEAD'), releases }
  writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`)
  return releases
    .map(
      ({ name, currentVersion, newVersion }) =>
        `- ${name} ${currentVersion} → ${newVersion}`
    )
    .join('\n')
}

export function verify(base) {
  const plan = JSON.parse(read(planFile))
  if (plan.base !== base)
    throw new Error('Main changed. Run Release again to refresh the PR.')
  const packages = workspace()
  const files = new Set(changed(base))
  const selected = []
  for (const { name, currentVersion, newVersion } of plan.releases) {
    const { dir, pkg } = packages.get(name) ?? {}
    if (
      !pkg ||
      pkg.version !== newVersion ||
      !/^\d+\.\d+\.\d+$/.test(newVersion)
    ) {
      throw new Error(`Invalid release for ${name}`)
    }
    const manifest = `packages/${dir}/package.json`
    const previous = JSON.parse(git('show', `${base}:${manifest}`))
    if (
      previous.version !== currentVersion ||
      !isDeepStrictEqual(pkg, { ...previous, version: newVersion })
    ) {
      throw new Error(`Unexpected manifest changes for ${name}`)
    }
    const changelog = `packages/${dir}/CHANGELOG.md`
    if (!files.delete(changelog))
      throw new Error(`Missing changelog for ${name}`)
    files.delete(manifest)
    const [, version, notes] = read(changelog).split(/^## (.+)$/m)
    if (version !== newVersion || !notes?.trim())
      throw new Error(`Missing notes for ${name}`)
    selected.push({ name, tag: `${dir}-v${newVersion}`, notes: notes.trim() })
  }
  if (!selected.length || !files.delete(planFile))
    throw new Error('Missing release plan')
  for (const file of files) {
    if (
      file === '.changeset/ledger.yaml' ||
      /^\.changeset\/[^/]+\.md$/.test(file)
    )
      continue
    throw new Error(`Unexpected file in release: ${file}`)
  }
  return selected
}

export function publishArgs(selected) {
  const filters = selected.flatMap(({ name }) => ['--filter', name])
  return [
    '-r',
    ...filters,
    '--fail-if-no-match',
    'publish',
    '--access=public',
    '--publish-wait-timeout=300000',
    '--report-summary',
  ]
}

export function publish(base) {
  execFileSync('pnpm', publishArgs(verify(base)), { stdio: 'inherit' })
}

export async function createReleases(github, repo, base, sha, core) {
  for (const { tag, notes } of verify(base)) {
    const { repos } = github.rest
    let release
    try {
      release = (await repos.getReleaseByTag({ ...repo, tag })).data
    } catch (error) {
      if (error.status !== 404) throw error
      release = (
        await repos.createRelease({
          ...repo,
          tag_name: tag,
          target_commitish: sha,
          name: tag,
          body: notes,
        })
      ).data
    }
    core.summary.addRaw(`- [${tag}](${release.html_url})\n`)
  }
  await core.summary.write()
}

export async function checkChanges(base, releaseBranch) {
  const files = changed(base)
  if (files.includes(planFile)) {
    if (!releaseBranch)
      throw new Error(
        'Only the pnpm-release branch can change the release plan'
      )
    return verify(base)
  }
  if (files.includes('.changeset/ledger.yaml'))
    throw new Error('Only a release PR can change the ledger')
  const { parse } = await import('yaml')
  const declared = new Set()
  for (const file of files) {
    if (!/^\.changeset\/[^/]+\.md$/.test(file) || !existsSync(file)) continue
    const header = read(file).split(/^---\s*$/m)[1]
    if (header)
      for (const name of Object.keys(parse(header) ?? {})) declared.add(name)
  }
  for (const [name, { dir }] of workspace()) {
    const prefix = `packages/${dir}/`
    const relevant = files.some(
      (file) =>
        file.startsWith(prefix) &&
        !/^(?:tests?\/|docs\/|.*\.md$)/i.test(file.slice(prefix.length))
    )
    if (relevant && !declared.has(name)) {
      throw new Error(
        `Run pnpm change ${name} and commit the intent. Use --bump none for internal changes.`
      )
    }
  }
}
