import { setTimeout as sleep } from 'node:timers/promises'

const registry = 'https://registry.npmjs.org'

async function available(name, version, request) {
  const options = { signal: AbortSignal.timeout(10_000), redirect: 'error' }
  const metadata = await request(`${registry}/${name.replace('/', '%2f')}`, {
    ...options,
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  })
  if (metadata.status !== 200) return false
  const pkg = (await metadata.json()).versions?.[version]
  // Never send a request to an arbitrary URL supplied by registry metadata.
  const file = `${name.split('/').at(-1)}-${version}.tgz`
  const tarball = `${registry}/${name}/-/${file}`
  if (
    pkg?.name !== name ||
    pkg.version !== version ||
    pkg.dist?.tarball !== tarball
  )
    return false
  const response = await request(tarball, { ...options, method: 'HEAD' })
  return response.status === 200
}

// Give npm time to propagate an accepted upload without publishing again.
export async function confirmNpm(
  name,
  version,
  log,
  { request = fetch, wait = sleep } = {}
) {
  for (const delay of [0, 15_000, 30_000, 60_000]) {
    if (delay) await wait(delay)
    try {
      if (await available(name, version, request)) return true
      log(`npm has not confirmed ${name}@${version} yet`)
    } catch (error) {
      log(`npm lookup failed for ${name}@${version}: ${error.message}`)
    }
  }
  return false
}
