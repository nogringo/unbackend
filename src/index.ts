import { open as openWith, type Database, type OpenOptions } from './database.js'

export type { Collection, Doc, Snapshot, Unsubscribe } from './collection.js'
export type { CloseReason, Database, OpenOptions, Status } from './database.js'
export type { ErasureReport } from './erasure.js'
export * from './errors.js'
export type { FileValue } from './file.js'
export type { Signer } from './identity.js'
export type { Json, JsonObject } from './json.js'
export type { EventTemplate, NostrEvent } from './nostr.js'
export type { SpaceState } from './space-engine.js'
export type { Role } from './space-event.js'
export type { InviteOptions, Space, SpaceMember } from './space.js'
export type { CreateSpaceOptions } from './spaces.js'
export { BLOB_PREFIX, MemoryStorage, type Changes, type DeviceStorage, type Entries } from './storage.js'
export type { ConnectionState, ProviderState, ProviderStatus, SyncStatus } from './sync.js'

/** Opens the data of an app on this device, and keeps it in sync from then on. */
export const open = (options: OpenOptions): Promise<Database> => openWith(options)
