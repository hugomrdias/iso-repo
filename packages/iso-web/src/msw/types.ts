import type {
  StartOptions as BrowserStartOptions,
  SetupWorker,
} from 'msw/browser'
import type { DefineNetworkOptions, InterceptorSource } from 'msw/experimental'
import type { SetupServer } from 'msw/node'

export type CloudflareStartOptions = Pick<
  DefineNetworkOptions<InterceptorSource[]>,
  'onUnhandledFrame' | 'context'
>

export interface StartOptions {
  browser?: BrowserStartOptions
  node?: Parameters<SetupServer['listen']>[0]
  cloudflare?: CloudflareStartOptions
}

export interface BrowserNodeServer {
  start: (
    options?: StartOptions
  ) => Promise<ServiceWorkerRegistration | undefined>

  stop: SetupWorker['stop']

  use: SetupServer['use']

  restoreHandlers: SetupServer['restoreHandlers']

  resetHandlers: SetupServer['resetHandlers']

  listHandlers: SetupServer['listHandlers']

  events: SetupServer['events']
}
