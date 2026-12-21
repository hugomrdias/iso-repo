import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { setup } from 'iso-web/msw'
import { HttpResponse, http } from 'msw'
import { ws } from 'msw/ws'

describe('msw cloudflare', () => {
  const server = setup()
  let started = false

  afterEach(async () => {
    server.resetHandlers()
    if (started) {
      await server.stop()
      started = false
    }
  })

  it('should run in Cloudflare Workers runtime', () => {
    assert.equal(navigator.userAgent, 'Cloudflare-Workers')
  })

  it('should apply cloudflare start options and reset them on restart', async () => {
    /** @type {string[]} */
    const unhandled = []

    await server.start({
      cloudflare: {
        context: { baseUrl: 'https://msw-cf.test' },
        onUnhandledFrame({ frame }) {
          unhandled.push(
            /** @type {{ request: Request }} */ (frame.data).request.url
          )
        },
      },
    })
    started = true

    server.use(http.get('/ping', () => HttpResponse.text('pong')))

    const response = await fetch('https://msw-cf.test/ping')
    assert.equal(await response.text(), 'pong')

    // Restart without cloudflare options: previous onUnhandledFrame callback should not fire
    await server.stop()
    started = false
    await server.start({
      cloudflare: {
        onUnhandledFrame: 'bypass',
      },
    })
    started = true

    server.use(
      http.get('https://msw-cf.test/after', () => HttpResponse.text('ok'))
    )
    const afterResponse = await fetch('https://msw-cf.test/after')
    assert.equal(await afterResponse.text(), 'ok')
    assert.deepEqual(unhandled, [])
  })

  it('should invoke custom onUnhandledFrame callback for unhandled requests', async () => {
    /** @type {string[]} */
    const unhandled = []

    await server.start({
      cloudflare: {
        onUnhandledFrame({ frame }) {
          unhandled.push(
            /** @type {{ request: Request }} */ (frame.data).request.url
          )
        },
      },
    })
    started = true

    await assert.rejects(() => fetch('http://127.0.0.1:1/unhandled'))
    assert.deepEqual(unhandled, ['http://127.0.0.1:1/unhandled'])
  })

  it('should intercept WebSocket upgrade requests', async () => {
    await server.start()
    started = true

    const api = ws.link('ws://msw-cf.test/socket')
    server.use(
      api.addEventListener('connection', ({ client }) => {
        client.send('hello from worker mock')
      })
    )

    const response =
      /** @type {Response & { webSocket?: WebSocket & { accept(): void } }} */ (
        await fetch('http://msw-cf.test/socket', {
          headers: { upgrade: 'websocket' },
        })
      )
    assert.equal(response.status, 101)
    assert.ok(response.webSocket)

    const socket = response.webSocket
    socket.accept()
    const message = await new Promise((resolve) => {
      socket.addEventListener(
        'message',
        (event) => resolve(/** @type {MessageEvent} */ (event).data),
        { once: true }
      )
    })
    assert.equal(message, 'hello from worker mock')
    socket.close()
  })
})
