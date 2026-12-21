import './cloudflare-globals.js'
import { setupNetwork } from '@msw/cloudflare'

/**
 * @returns {import('./types.ts').BrowserNodeServer}
 */
export function setup() {
  // biome-ignore lint/complexity/noArguments: needed
  if (arguments.length > 0) {
    throw new Error(
      'setup takes no arguments use server.use(...handlers) instead'
    )
  }
  const network = setupNetwork()
  return {
    start: async (options) => {
      network.configure({
        onUnhandledFrame: options?.cloudflare?.onUnhandledFrame ?? 'warn',
        context: {
          quiet: true,
          ...options?.cloudflare?.context,
        },
      })
      await network.enable()
      return undefined
    },
    stop: network.disable.bind(network),
    resetHandlers: network.resetHandlers.bind(network),
    use: network.use.bind(network),
    restoreHandlers: network.restoreHandlers.bind(network),
    listHandlers: network.listHandlers.bind(network),
    events: network.events,
  }
}
