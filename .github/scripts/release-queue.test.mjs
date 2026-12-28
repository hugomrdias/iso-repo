import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { advance, blockers, runQueue } from './release-queue.mjs'

const repo = { owner: 'owner', repo: 'project' }
const ready = { name: 'release:ready' }
const main = 'main-sha'

function release(name, number) {
  return {
    number,
    name,
    state: 'open',
    mergeable_state: 'clean',
    user: { login: repo.owner },
    base: { ref: 'main', sha: main },
    head: {
      ref: `release-please--branches--main--components--${name}`,
      sha: `head-${number}`,
      repo: { full_name: 'owner/project' },
    },
    labels: [ready, { name: 'autorelease: pending' }],
  }
}

function setup() {
  const dns = release('iso-dns', 1)
  const ip = release('iso-ip-codec', 2)
  const prs = [dns, ip]
  const changes = []
  const publication = {
    name: 'Publish ["packages/iso-ip-codec"]',
    conclusion: 'success',
  }
  const run = {
    status: 'completed',
    conclusion: 'success',
    id: 5,
    html_url: 'https://github.com/owner/project/actions/runs/5',
  }
  const byId = (n) => prs.find((p) => p.number === n)
  const data = (value) => ({ data: value })
  const github = {
    paginate: (fn, args) => fn(args),
    rest: {
      issues: {
        listForRepo: () =>
          prs
            .filter((p) => p.labels.includes(ready))
            .map((p) => ({ ...p, pull_request: {} })),
        listEvents: () => [
          { event: 'labeled', label: ready, actor: { login: 'admin' } },
        ],
        removeLabel: ({ issue_number }) =>
          changes.push(['clear', issue_number]),
      },
      pulls: {
        list: () => prs.filter((p) => p.state === 'open'),
        get: ({ pull_number }) => data(byId(pull_number)),
        listFiles: ({ pull_number }) => {
          const dir = `packages/${byId(pull_number).name}`
          return [
            '.github/release-please-manifest.json',
            `${dir}/package.json`,
            `${dir}/CHANGELOG.md`,
          ].map((filename) => ({ filename, status: 'modified' }))
        },
        merge: ({ pull_number, sha, merge_method }) => {
          changes.push([merge_method, pull_number, sha])
          return data({ merged: true, sha: 'merge-sha' })
        },
      },
      repos: {
        compareCommitsWithBasehead: () =>
          data({ merge_base_commit: { sha: main } }),
        getCollaboratorPermissionLevel: () => data({ permission: 'write' }),
        getContent: ({ path, ref }) => {
          const pkg = JSON.parse(readFileSync(path, 'utf8'))
          const name = prs.find((p) => p.head.sha === ref).name
          pkg[path.endsWith('package.json') ? 'version' : `packages/${name}`] =
            '9.0.0'
          return data({
            content: Buffer.from(JSON.stringify(pkg)).toString('base64'),
          })
        },
      },
      actions: {
        listWorkflowRuns: ({ head_sha, workflow_id, event }) => {
          if (workflow_id === 'release.yml') {
            assert.equal(head_sha, 'merged-ip')
            assert.equal(event, 'push')
            return data({ workflow_runs: [run] })
          }
          assert.equal(workflow_id, 'ci.yml')
          const pr = prs.find((p) => p.head.sha === head_sha)
          return data({
            workflow_runs: [{ conclusion: 'success', pull_requests: [pr] }],
          })
        },
        listJobsForWorkflowRun: () => [
          { name: 'npm', conclusion: 'success', steps: [publication] },
        ],
      },
    },
  }
  const summaries = []
  let markdown = ''
  const summary = {
    addRaw(text) {
      markdown += text
      return this
    },
    write() {
      summaries.push(markdown)
      markdown = ''
    },
  }
  return {
    summaries,
    runQueue: () =>
      runQueue(github, repo, main, { summary, info: () => undefined }),
    ip,
    dns,
    prs,
    changes,
    publication,
    run,
    api: github.rest,
    tick: (npm) => advance(github, repo, main, () => undefined, { npm }),
    merged: () =>
      Object.assign(ip, {
        state: 'closed',
        merged: true,
        merge_commit_sha: 'merged-ip',
      }),
  }
}

test('follows transitive runtime dependencies but skips dev dependencies', () => {
  assert.deepEqual(blockers('iso-signatures', new Set(['iso-web'])), [
    'iso-web',
  ])
  assert.deepEqual(blockers('iso-web', new Set(['iso-kv'])), [])
})

test('green CI still waits for the release head to include main', async () => {
  const q = setup()
  const files = q.api.pulls.listFiles
  q.api.pulls.listFiles = assert.fail
  const comparisons = []
  q.api.repos.compareCommitsWithBasehead = ({ basehead }) => {
    comparisons.push(basehead)
    const sha = basehead === `${main}...refreshed` ? main : 'older-main'
    return { data: { merge_base_commit: { sha } } }
  }
  await q.tick()
  assert.deepEqual(q.changes, [])

  q.ip.head.sha = 'refreshed'
  q.api.pulls.listFiles = files
  await q.tick()
  assert.deepEqual(comparisons, [`${main}...head-2`, `${main}...refreshed`])
  assert.deepEqual(q.changes, [['squash', 2, 'refreshed']])
})

test('waits for pending checks and merges on the next clean run', async () => {
  const q = setup()
  q.ip.mergeable_state = 'unstable'
  await q.tick()
  assert.deepEqual(q.changes, [])

  q.ip.mergeable_state = 'clean'
  await q.tick()
  assert.deepEqual(q.changes, [['squash', 2, 'head-2']])
})

test('an unavailable ancestry check prevents merging', async () => {
  const q = setup()
  q.api.repos.compareCommitsWithBasehead = () => {
    throw new Error('comparison unavailable')
  }
  await assert.rejects(q.tick(), /comparison unavailable/)
  assert.deepEqual(q.changes, [])
})

test('merges just the dependency, pinned to the checked SHA', async () => {
  const q = setup()
  q.prs.push(release('iso-hash', 3))
  await q.tick()
  assert.deepEqual(q.changes, [['squash', 2, 'head-2']])
})

test('does not auto-select an unlabeled dependency or skip ahead', async () => {
  const q = setup()
  q.ip.labels = []
  await q.tick()
  assert.deepEqual(q.changes, [])
})

test('summary links missing dependencies and distinguishes queued ones', async () => {
  const q = setup()
  q.ip.labels = []
  await q.runQueue()
  assert.ok(
    q.summaries[0].includes(
      '[iso-dns #1](https://github.com/owner/project/pull/1)'
    )
  )
  assert.ok(
    q.summaries[0].includes(
      '[iso-ip-codec #2](https://github.com/owner/project/pull/2)'
    )
  )
  assert.match(q.summaries[0], /add `release:ready`/)
  assert.deepEqual(q.changes, [])

  q.ip.labels = [ready, { name: 'autorelease: pending' }]
  await q.runQueue()
  assert.match(q.summaries[1], /Already queued/)
  assert.doesNotMatch(q.summaries[1], /add `release:ready`/)
  assert.match(q.summaries[1], /Merged .*iso-ip-codec/)
})

test('summary links failed CI and preserves errors without rendering raw API messages', async () => {
  const q = setup()
  q.api.actions.listWorkflowRuns = () => ({
    data: { workflow_runs: [{ ...q.run, conclusion: 'failure' }] },
  })
  await q.runQueue()
  assert.ok(
    q.summaries[0].includes(`[CI](${q.run.html_url}) ended with \`failure\``)
  )
  q.api.actions.listWorkflowRuns = () => {
    throw new Error('untrusted API response')
  }
  await assert.rejects(q.runQueue(), /untrusted API response/)
  assert.match(q.summaries[1], /Check the job log/)
  assert.doesNotMatch(q.summaries[1], /untrusted/)
})

test('summary shows publication waits, failures and cleanup', async () => {
  const q = setup()
  q.merged()
  q.run.status = 'in_progress'
  await q.runQueue()
  assert.ok(q.summaries[0].includes(`waiting for [Release](${q.run.html_url})`))
  q.run.status = 'completed'
  q.run.conclusion = 'failure'
  await assert.rejects(q.runQueue(), /paused/)
  assert.match(q.summaries[1], /Queue paused.*iso-ip-codec/)
  q.run.conclusion = 'success'
  await q.runQueue()
  assert.match(q.summaries[2], /published.*Removed `release:ready`/)
})

test('only confirmed publication of the merged dependency unlocks the next PR', async () => {
  const q = setup()
  q.merged()
  q.run.status = 'in_progress'
  await q.tick()
  q.run.status = 'completed'
  q.run.conclusion = 'failure'
  await assert.rejects(q.tick(), /paused/)
  q.run.conclusion = 'success'
  q.publication.name = 'Publish ["packages/iso-hash"]'
  await assert.rejects(q.tick(), /paused/)
  assert.deepEqual(q.changes, [])
  q.publication.name = 'Publish ["packages/iso-ip-codec"]'
  await q.tick()
  assert.deepEqual(q.changes, [
    ['clear', 2],
    ['squash', 1, 'head-1'],
  ])
})

test('rejects unauthorized labels and non-release changes', async () => {
  const q = setup()
  const check = q.api.repos.getCollaboratorPermissionLevel
  q.api.repos.getCollaboratorPermissionLevel = () => ({
    data: { permission: 'read' },
  })
  await assert.rejects(q.tick(), /Unauthorized/)
  q.api.repos.getCollaboratorPermissionLevel = check
  q.api.repos.getContent = () => ({
    data: {
      content: Buffer.from('{"version":"9.0.0","scripts":{}}').toString(
        'base64'
      ),
    },
  })
  await assert.rejects(q.tick(), /metadata/)
  q.api.pulls.listFiles = () => [{ filename: 'unrelated.js' }]
  await assert.rejects(q.tick(), /files/)
  assert.deepEqual(q.changes, [])
})

test('skips stale CI, removed labels, blocked PRs and changed heads', async () => {
  for (const change of [
    { draft: true },
    { mergeable_state: 'blocked' },
    { labels: [] },
    { head: { sha: 'new' } },
    { base: { ref: 'main', sha: 'old' } },
  ]) {
    const q = setup()
    q.api.pulls.get = () => ({ data: { ...q.ip, ...change } })
    await q.tick()
    assert.deepEqual(q.changes, [])
  }
  const q = setup()
  q.api.actions.listWorkflowRuns = () => ({ data: { workflow_runs: [] } })
  await q.tick()
  assert.deepEqual(q.changes, [])
})

test('never merges a fork or unrelated branch', async () => {
  const q = setup()
  q.ip.head.repo.full_name = 'fork/project'
  q.dns.head.ref = 'feature'
  await q.tick()
  assert.deepEqual(q.changes, [])
})

test('a skipped publish job or absent release run keeps the queue locked', async () => {
  const q = setup()
  q.merged()
  q.api.actions.listJobsForWorkflowRun = () => [
    { name: 'npm', conclusion: 'skipped' },
  ]
  await assert.rejects(q.tick(), /paused/)
  q.api.actions.listWorkflowRuns = () => ({ data: { workflow_runs: [] } })
  await q.tick()
  assert.deepEqual(q.changes, [])
})

test('CI must have passed for this PR and the checked-out base', async () => {
  const q = setup()
  for (const [number, sha, conclusion] of [
    [2, 'old', 'success'],
    [3, main, 'success'],
    [2, main, 'failure'],
  ]) {
    q.api.actions.listWorkflowRuns = () => ({
      data: {
        workflow_runs: [
          { conclusion, pull_requests: [{ number, base: { sha } }] },
        ],
      },
    })
    await q.tick()
  }
  assert.deepEqual(q.changes, [])
})

function failedPublish() {
  const q = setup()
  q.merged()
  q.run.conclusion = 'failure'
  q.publication.conclusion = 'failure'
  const job = { name: 'npm', conclusion: 'failure', steps: [q.publication] }
  const jobs = [{ name: 'release', conclusion: 'success' }, job]
  q.api.actions.listJobsForWorkflowRun = () => jobs
  const getContent = q.api.repos.getContent
  q.api.repos.getContent = (args) => {
    if (args.ref === 'head-1') return getContent(args)
    assert.equal(args.ref, 'merged-ip')
    assert.equal(args.path, 'packages/iso-ip-codec/package.json')
    const pkg = { name: 'iso-ip-codec', version: '8.2.1' }
    return {
      data: { content: Buffer.from(JSON.stringify(pkg)).toString('base64') },
    }
  }
  return { ...q, job, jobs }
}

const tarball =
  'https://registry.npmjs.org/iso-ip-codec/-/iso-ip-codec-8.2.1.tgz'
function metadata(url = tarball) {
  return Response.json({
    versions: {
      '8.2.1': {
        name: 'iso-ip-codec',
        version: '8.2.1',
        dist: { tarball: url },
      },
    },
  })
}

test('recovers the merged version after registry and tarball delays, then advances once', async () => {
  const q = failedPublish()
  const waits = []
  const calls = []
  const responses = [
    new Response(null, { status: 404 }),
    metadata(),
    new Response(null, { status: 503 }),
    metadata(),
    new Response(),
  ]
  await q.tick({
    wait: (ms) => waits.push(ms),
    request: (url, options) => {
      assert.equal(options.redirect, 'error')
      calls.push([options.method ?? 'GET', url])
      return responses.shift()
    },
  })
  const info = ['GET', 'https://registry.npmjs.org/iso-ip-codec']
  assert.deepEqual(calls, [
    info,
    info,
    ['HEAD', tarball],
    info,
    ['HEAD', tarball],
  ])
  assert.deepEqual(waits, [15000, 30000])
  assert.deepEqual(q.changes, [
    ['clear', 2],
    ['squash', 1, 'head-1'],
  ])
})

test('recovers a timed-out npm job for a confirmed upload', async () => {
  const q = failedPublish()
  q.job.conclusion = 'timed_out'
  q.publication.conclusion = 'cancelled'
  await q.tick({
    request: (url) => (url === tarball ? new Response() : metadata()),
    wait: assert.fail,
  })
  assert.equal(q.changes.length, 2)
})

test('unavailable, wrong or untrusted registry data never releases the lock', async () => {
  for (const response of [
    () => Response.json({ versions: { '8.2.2': {} } }),
    () => metadata('https://example.org/file.tgz'),
    () => {
      throw Error('offline')
    },
    () => new Response(null, { status: 503 }),
  ]) {
    const q = failedPublish()
    const waits = []
    const urls = []
    await assert.rejects(
      q.tick({
        wait: (ms) => waits.push(ms),
        request: (url) => {
          urls.push(url)
          return response()
        },
      }),
      /paused/
    )
    assert.deepEqual(waits, [15000, 30000, 60000])
    assert.deepEqual(
      urls,
      Array(4).fill('https://registry.npmjs.org/iso-ip-codec')
    )
    assert.deepEqual(q.changes, [])
  }
})

test('recovery cannot override cancelled runs, other failures, skipped publication or partial batches', async () => {
  for (const change of [
    (q) => {
      q.run.conclusion = 'cancelled'
    },
    (q) => q.jobs.push({ name: 'docs', conclusion: 'failure' }),
    (q) => q.job.steps.unshift({ name: 'Build', conclusion: 'failure' }),
    (q) => {
      q.publication.conclusion = 'skipped'
    },
    (q) => {
      q.publication.name =
        'Publish ["packages/iso-ip-codec","packages/iso-dns"]'
    },
  ]) {
    const q = failedPublish()
    change(q)
    await assert.rejects(
      q.tick({ request: assert.fail, wait: assert.fail }),
      /paused/
    )
    assert.deepEqual(q.changes, [])
  }
})
