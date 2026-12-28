import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { confirmNpm } from './npm-availability.mjs'

const ready = 'release:ready'
const prefix = 'release-please--branches--main--components--'
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const { packages } = read('.github/release-please-config.json')
const workspace = new Map(
  Object.keys(packages).map((dir) => {
    const pkg = read(`${dir}/package.json`)
    return [pkg.name, { ...pkg, dir }]
  })
)

// Follow runtime edges through packages with no release of their own.
export function blockers(name, pending) {
  const seen = new Set()
  function visit(key) {
    const pkg = workspace.get(key)
    if (!pkg || seen.has(key)) return
    seen.add(key)
    for (const dep of Object.keys({
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    }))
      visit(dep)
  }
  visit(name)
  seen.delete(name)
  return [...seen].filter((dep) => pending.has(dep))
}

function component(pr, repo) {
  if (
    pr.base.ref !== 'main' ||
    pr.head.repo?.full_name !== `${repo.owner}/${repo.repo}` ||
    pr.user.login !== repo.owner ||
    !pr.head.ref.startsWith(prefix)
  )
    return
  const componentName = pr.head.ref.slice(prefix.length)
  return [...workspace.values()].find(
    (pkg) => pkg.dir === `packages/${componentName}`
  )?.name
}

function labeled(pr, label) {
  return pr.labels.some((item) => item.name === label)
}

function apiClient(github, repo) {
  const { actions, issues, pulls, repos } = github.rest
  const list = (method, args) =>
    github.paginate(method, { ...repo, per_page: 100, ...args })
  const get = async (method, args) => (await method({ ...repo, ...args })).data
  const pull = (pull_number) => get(pulls.get, { pull_number })
  const latest = async (workflow_id, event, head_sha) => {
    const { workflow_runs } = await get(actions.listWorkflowRuns, {
      workflow_id,
      event,
      head_sha,
      per_page: 1,
    })
    return workflow_runs[0]
  }

  const readJson = async (path, ref) => {
    const file = await get(repos.getContent, { path, ref })
    return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
  }
  return { actions, issues, pulls, repos, list, get, pull, latest, readJson }
}

async function verifyPublication(api, run, pr, name, log, npm) {
  const jobs = await api.list(api.actions.listJobsForWorkflowRun, {
    run_id: run.id,
  })
  const job = jobs.find((item) => item.name === 'npm')
  const step = job?.steps?.find((item) => item.name.startsWith('Publish ['))
  const paths = step ? JSON.parse(step.name.slice('Publish '.length)) : []
  const dir = workspace.get(name).dir
  const paused = new Error(
    `Queue paused. Verify npm publication for ${name} in ${run.html_url}`
  )
  if (!paths.includes(dir)) throw paused
  if (
    run.conclusion === 'success' &&
    job.conclusion === 'success' &&
    step.conclusion === 'success'
  )
    return

  // Only an attempted publish can be recovered. Never excuse a failed build,
  // cancelled release, partial batch or an unrelated failed job.
  const failed = (item) => ['failure', 'timed_out'].includes(item.conclusion)
  const passed = (item) => ['success', 'skipped'].includes(item.conclusion)
  const timedOut =
    job.conclusion === 'timed_out' && step.conclusion === 'cancelled'
  if (paths.length !== 1 || !failed(run) || !failed(job)) throw paused
  if (!failed(step) && !timedOut) throw paused
  if (
    !jobs.some(
      (item) => item.name === 'release' && item.conclusion === 'success'
    )
  )
    throw paused
  if (!jobs.every((item) => item === job || passed(item))) throw paused
  if (!job.steps.every((item) => item === step || passed(item))) throw paused

  // main may have advanced since the upload. Verify exactly what was merged.
  const pkg = await api.readJson(`${dir}/package.json`, pr.merge_commit_sha)
  if (pkg.name !== name || !/^\d+\.\d+\.\d+$/.test(pkg.version)) throw paused
  if (!(await confirmNpm(name, pkg.version, log, npm))) throw paused
  log(`Recovered ${name}@${pkg.version} from npm after ${run.html_url}`)
}

async function verifyLabel(api, name, candidate) {
  const { get, list, issues, repos } = api
  // Applying a label normally only requires triage access. Require write.
  const events = await list(issues.listEvents, {
    issue_number: candidate.number,
  })
  const actor = events.findLast(
    (e) => e.event === 'labeled' && e.label.name === ready
  )?.actor?.login
  if (!actor) throw new Error(`Cannot verify who queued ${name}`)
  const { permission } = await get(repos.getCollaboratorPermissionLevel, {
    username: actor,
  })
  if (!['admin', 'write', 'maintain'].includes(permission))
    throw new Error(`Unauthorized label on ${name}`)
}

async function verifyRelease(api, name, candidate) {
  const { list, pulls } = api
  const sha = candidate.head.sha
  const dir = workspace.get(name).dir
  const allowed = new Set([
    '.github/release-please-manifest.json',
    `${dir}/package.json`,
    `${dir}/CHANGELOG.md`,
  ])
  const files = await list(pulls.listFiles, { pull_number: candidate.number })
  if (
    files.length !== allowed.size ||
    files.some(
      (f) =>
        !allowed.has(f.filename) || !['modified', 'added'].includes(f.status)
    )
  ) {
    throw new Error(`Unexpected release files for ${name}`)
  }

  // A branch name and file allowlist alone cannot rule out new lifecycle scripts.
  const atHead = (path) => api.readJson(path, sha)
  const manifest = '.github/release-please-manifest.json'
  const pkg = await atHead(`${dir}/package.json`)
  const version = pkg.version
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    version === workspace.get(name).version ||
    !isDeepStrictEqual(pkg, { ...read(`${dir}/package.json`), version }) ||
    !isDeepStrictEqual(await atHead(manifest), {
      ...read(manifest),
      [dir]: version,
    })
  ) {
    throw new Error(`Unexpected release metadata for ${name}`)
  }
}

export async function advance(github, repo, main, log, npm) {
  const api = apiClient(github, repo)
  const { issues, pulls, list, get, pull, latest } = api
  // A merged PR keeps its label as a durable lock, including across failures,
  // unrelated pushes, and duplicate or out-of-order workflow notifications.
  const selected = await list(issues.listForRepo, {
    state: 'all',
    labels: ready,
  })
  if (!selected.length) return
  for (const issue of selected) {
    if (!issue.pull_request || issue.state !== 'closed') continue
    const pr = await pull(issue.number)
    const name = component(pr, repo)
    if (!name || !pr.merged) continue
    const run = await latest('release.yml', 'push', pr.merge_commit_sha)
    if (run?.status !== 'completed') return log(`Waiting for Release: ${name}`)
    await verifyPublication(api, run, pr, name, log, npm)
    await issues.removeLabel({
      ...repo,
      issue_number: issue.number,
      name: ready,
    })
  }

  const pending = new Map()
  for (const pr of await list(pulls.list, { base: 'main', state: 'open' })) {
    const name = component(pr, repo)
    if (name) pending.set(name, pr)
  }

  for (const [name, candidate] of pending) {
    if (
      !labeled(candidate, ready) ||
      !labeled(candidate, 'autorelease: pending')
    )
      continue
    const waiting = blockers(name, pending)
    if (waiting.length) {
      log(`${name} waiting for release PRs: ${waiting.join(', ')}`)
      continue
    }

    await verifyLabel(api, name, candidate)
    const sha = candidate.head.sha
    const ci = await latest('ci.yml', 'pull_request', sha)
    if (
      ci?.conclusion !== 'success' ||
      !ci.pull_requests.some(
        (p) => p.number === candidate.number && p.base.sha === main
      )
    ) {
      log(`Waiting for CI against current main: ${name}`)
      continue
    }
    // CI can pass on GitHub's synthetic merge even when the branch is stale.
    // Check ancestry before comparing release files against the new manifest.
    const comparison = await get(api.repos.compareCommitsWithBasehead, {
      basehead: `${main}...${sha}`,
      per_page: 1,
    })
    if (comparison.merge_base_commit.sha !== main) {
      log(`Waiting for Release Please to update ${name} with main at ${main}`)
      continue
    }

    await verifyRelease(api, name, candidate)
    const pr = await pull(candidate.number)
    if (
      component(pr, repo) !== name ||
      pr.head.sha !== sha ||
      pr.base.sha !== main ||
      pr.state !== 'open' ||
      pr.draft ||
      pr.mergeable_state !== 'clean' ||
      !labeled(pr, ready) ||
      !labeled(pr, 'autorelease: pending')
    ) {
      log(
        `PR is no longer ready: ${name} (mergeable_state=${pr.mergeable_state})`
      )
      continue
    }
    const result = await get(pulls.merge, {
      pull_number: pr.number,
      sha,
      merge_method: 'squash',
    })
    if (!result.merged) throw new Error(result.message)
    log(`Merged ${name} at ${result.sha}`)
    return
  }
}
