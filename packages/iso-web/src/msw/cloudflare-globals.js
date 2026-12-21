// workerd does not expose BroadcastChannel on globalThis, while msw/ws
// (imported by @msw/cloudflare) instantiates one at module load time.
if (typeof globalThis.BroadcastChannel === 'undefined') {
  class BroadcastChannel extends EventTarget {
    /** @type {((event: MessageEvent) => void) | null} */
    onmessage = null
    /** @type {((event: MessageEvent) => void) | null} */
    onmessageerror = null

    /**
     * @param {string} name
     */
    constructor(name) {
      super()
      this.name = String(name)
    }

    /**
     * @param {unknown} _message
     */
    postMessage(_message) {
      // No cross-isolate broadcast in workerd
    }

    close() {
      // No underlying channel to close
    }
  }

  globalThis.BroadcastChannel = BroadcastChannel
}
