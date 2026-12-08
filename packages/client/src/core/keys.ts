import type { EventContext } from "@moeru/eventa"
import { defineKey, type KeyReference } from "injeca"
import type { DeskfleetDesktopApi } from "../desktop-api.ts"
import type { KeyValueStorageLike } from "../sdk/storage.ts"

export const clientRawAdapterCoreKey = defineKey<DeskfleetDesktopApi>(
  "deskfleet:client:core:raw-adapter",
  { exclusive: true },
)

export const clientRawEventaContextCoreKey = defineKey<EventContext<any, any>>(
  "deskfleet:client:core:raw-eventa-context",
  { exclusive: true },
)

export const clientRawStorageBackendCoreKey = defineKey<KeyValueStorageLike>(
  "deskfleet:client:core:raw-storage-backend",
  { exclusive: true },
)

/** Private client core keys isolated from every plugin container (system and user-level). */
export const CLIENT_CORE_PRIVATE_KEYS: readonly KeyReference[] = [
  clientRawAdapterCoreKey,
  clientRawEventaContextCoreKey,
  clientRawStorageBackendCoreKey,
]
