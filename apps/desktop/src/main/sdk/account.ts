import type { CentralApi } from "@deskfleet/client/central"
import { defineKey } from "injeca"

/** Narrow authenticated Central API exposed to account-stage desktop main plugins. */
export const centralApiSdkKey = defineKey<CentralApi>(
  "deskfleet:desktop-main:sdk:central",
  { exclusive: true },
)
