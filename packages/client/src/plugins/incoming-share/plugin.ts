import type { IncomingShareApi } from "../../incoming-share.ts"
import {
  incomingShareApiKey,
  provideClientStaticApi,
  type PluginDefinition,
} from "../../sdk/index.ts"

export function createStaticIncomingShareClientPlugin(api: IncomingShareApi): PluginDefinition {
  return provideClientStaticApi("incoming-share", incomingShareApiKey, api)
}
