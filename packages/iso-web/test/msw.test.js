import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import { setup } from 'iso-web/msw'
import { HttpResponse, http } from 'msw'

const server = setup()

describe('msw', () => {
  before(async () => {
    await server.start()
  })

  beforeEach(() => {
    server.resetHandlers()
  })

  after(async () => {
    await server.stop()
  })

  it('should throw when setup is called with arguments', () => {
    assert.throws(
      () => setup(http.get('https://msw-shim.test/arg', () => new Response())),
      /setup takes no arguments/
    )
  })

  it('should intercept fetch requests and manage handlers', async () => {
    assert.equal(server.listHandlers().length, 0)

    server.use(
      http.get('https://msw-shim.test/hello', () =>
        HttpResponse.json({ ok: true })
      )
    )
    assert.equal(server.listHandlers().length, 1)

    const response = await fetch('https://msw-shim.test/hello')
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })

    server.resetHandlers()
    assert.equal(server.listHandlers().length, 0)
  })

  it('should restore once handlers', async () => {
    server.use(
      http.get('https://msw-shim.test/once', () => HttpResponse.text('first'), {
        once: true,
      }),
      http.get('https://msw-shim.test/once', () =>
        HttpResponse.text('fallback')
      )
    )

    assert.equal(
      await (await fetch('https://msw-shim.test/once')).text(),
      'first'
    )
    assert.equal(
      await (await fetch('https://msw-shim.test/once')).text(),
      'fallback'
    )

    server.restoreHandlers()
    assert.equal(
      await (await fetch('https://msw-shim.test/once')).text(),
      'first'
    )
  })

  it('should emit lifecycle events', async () => {
    const url = 'https://msw-shim.test/events'
    // The browser worker can deliver response events after fetch has finished.
    /** @type {PromiseWithResolvers<void>} */
    const mocked = Promise.withResolvers()
    /** @type {string[]} */
    const seen = []
    /** @param {{ request: Request }} event */
    const onStart = ({ request }) => {
      if (request.url === url) seen.push('start')
    }
    /** @param {{ request: Request, response: Response }} event */
    const onMocked = ({ request, response }) => {
      if (request.url !== url) return
      seen.push(`mocked:${response.status}`)
      mocked.resolve()
    }

    server.events.on('request:start', onStart)
    server.events.on('response:mocked', onMocked)

    try {
      server.use(http.get(url, () => HttpResponse.text('ok', { status: 201 })))
      const response = await fetch(url)
      assert.equal(await response.text(), 'ok')
      await mocked.promise
    } finally {
      server.events.removeListener('request:start', onStart)
      server.events.removeListener('response:mocked', onMocked)
    }

    assert.deepEqual(seen, ['start', 'mocked:201'])
  })

  it('should support stop and restart', async () => {
    await server.stop()
    await server.start()

    server.use(
      http.get('https://msw-shim.test/restarted', () =>
        HttpResponse.text('back')
      )
    )
    const response = await fetch('https://msw-shim.test/restarted')
    assert.equal(await response.text(), 'back')
  })
})
