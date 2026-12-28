import { Collection, type Unsubscribe } from './collection.js'
import type { ErasureReport } from './erasure.js'
import { NotAnEditorError, NotOwnerError } from './errors.js'
import type { FileValue } from './file.js'
import { encodeSpaceAddress } from './invite.js'
import type { JsonObject } from './json.js'
import type { SpaceEngine, SpaceState } from './space-engine.js'
import type { Role } from './space-event.js'
import type { SpaceOwner } from './space-owner.js'
import type { SyncStatus } from './sync.js'
import { Feed } from './watchers.js'

export interface SpaceMember {
  readonly id: string
  /** Given by the owner. Nobody else knows it in a public space. */
  readonly name: string | undefined
  readonly role: 'owner' | Role
  /** The user of this device. */
  readonly isSelf: boolean
  /** Whether someone used the invite. Only the owner knows. */
  readonly hasJoined: boolean | undefined
}

export interface InviteOptions {
  readonly name?: string
  /** `viewer` unless told otherwise. In a public space, everyone is an editor. */
  readonly role?: Role
}

/** What the database does for its spaces. */
export interface SpaceActions {
  engine(): SpaceEngine
  invite(options: InviteOptions): Promise<string>
  getInvite(id: string): Promise<string>
  removeMember(id: string): Promise<void>
  /** Resolves once a change of the owner's documents is safe on the device. */
  save(): Promise<void>
  setProviders(urls: readonly string[]): Promise<void>
  leave(options: { readonly force?: boolean }): Promise<void>
  erase(): Promise<ErasureReport>
}

/** Collections shared by several people, or with everyone. */
export class Space {
  readonly files = {
    /** Keeps a file on the device, and gives what to put in a document of this space. */
    add: async (file: Blob): Promise<FileValue> => {
      const engine = this.#actions.engine()
      if (engine.role !== 'editor') throw new NotAnEditorError()
      return engine.files.add(file, { public: this.isPublic })
    },
    get: async (file: FileValue): Promise<Blob> => this.#actions.engine().files.get(file),
    /** The address of a file of a public space. */
    url: (file: FileValue): string => this.#actions.engine().files.url(file),
  }
  readonly members = {
    all: async (): Promise<SpaceMember[]> => this.#members(),
    /** Changes a name or a role. */
    update: async (id: string, changes: { readonly name?: string; readonly role?: Role }): Promise<void> => {
      const tools = this.#owner()
      if (changes.role !== undefined) this.#assertOther(id)
      tools.updateSeat(id, changes)
      await this.#actions.save()
    },
    /** The invite that was made for them, to send it again. */
    getInvite: async (id: string): Promise<string> => {
      this.#owner()
      this.#assertOther(id)
      return this.#actions.getInvite(id)
    },
    /** They keep what they already saw, and cannot read what comes next. */
    remove: async (id: string): Promise<void> => {
      this.#owner()
      this.#assertOther(id)
      await this.#actions.removeMember(id)
    },
  }
  readonly providers = {
    get: (): string[] => [...this.#actions.engine().providers],
    /** Moves the space to other providers. The members follow. */
    set: async (urls: readonly string[]): Promise<void> => {
      this.#owner()
      await this.#actions.setProviders(urls)
    },
  }
  readonly status = {
    get: (): SyncStatus => this.#actions.engine().status,
    watch: (callback: (status: SyncStatus) => void): Unsubscribe => (this.#actions.engine(), this.#statusFeed.watch(callback)),
    /** Resolves once a provider holds every change, new members included: an invite then works. */
    whenSent: async (): Promise<void> => (this.#actions.engine(), this.#statusFeed.until(({ pending }) => pending === 0)),
  }
  readonly #actions: SpaceActions
  readonly #feed = new Feed<Space>(() => this, () => this.#describe())
  readonly #statusFeed = new Feed<SyncStatus>(() => this.status.get())

  /** @internal */
  constructor(
    /** The same for all the members. */
    readonly id: string,
    readonly isPublic: boolean,
    actions: SpaceActions,
  ) {
    this.#actions = actions
  }

  /** Empty until the device has read the space. */
  get name(): string {
    return this.#actions.engine().replica.info?.name ?? ''
  }

  /** `null` for a visitor, and for someone who has no seat anymore. */
  get role(): 'owner' | Role | null {
    const { tools, role } = this.#actions.engine()
    return tools ? 'owner' : (role ?? null)
  }

  /** `removed`: the owner took the seat away. `closed`: the owner erased the space. What the device holds stays readable. */
  get state(): SpaceState {
    return this.#actions.engine().state
  }

  /** What to give to the visitors of a public space, `null` for a private one. */
  get address(): string | null {
    return this.isPublic ? encodeSpaceAddress({ owner: this.id, providers: this.providers.get() }) : null
  }

  collection<T extends object = JsonObject>(name: string): Collection<T> {
    return new Collection(this.#actions.engine().documents, name)
  }

  /** Gives a key to the space, for one person. It works after `status.whenSent()`. */
  async invite(options: InviteOptions = {}): Promise<string> {
    this.#owner()
    return this.#actions.invite(options)
  }

  async rename(name: string): Promise<void> {
    this.#owner().update({ name })
    await this.#actions.save()
  }

  /** Calls back when the name, the role, the state or the members change, and when one of them joins. */
  watch(callback: (space: Space) => void): Unsubscribe {
    this.#actions.engine()
    return this.#feed.watch(callback)
  }

  /** Forgets the space on all the user's devices. Refuses while changes are on no provider, unless they can be lost. */
  async leave(options: { readonly force?: boolean } = {}): Promise<void> {
    await this.#actions.leave(options)
  }

  /** Asks the providers to delete everything. The members keep the copy that is on their devices. */
  async erase(): Promise<ErasureReport> {
    this.#owner()
    return this.#actions.erase()
  }

  /** @internal */
  tell(): void {
    this.#feed.tell()
    this.#statusFeed.tell()
  }

  /** @internal */
  forget(): void {
    this.#feed.clear()
    this.#statusFeed.clear()
  }

  #owner(): SpaceOwner {
    const { tools } = this.#actions.engine()
    if (!tools) throw new NotOwnerError()
    return tools
  }

  #assertOther(id: string): void {
    if (this.#members().find((member) => member.id === id)?.isSelf) throw new TypeError('The owner always has a seat')
  }

  #members(): SpaceMember[] {
    const { tools, replica, seat } = this.#actions.engine()
    const members = tools?.members() ?? replica.info?.members ?? new Map()
    const owner = tools ? seat : replica.info?.ownerSeat
    const arrived = tools?.arrived()
    return [...members].map(([id, { name, role }]) => ({
      id, name, role: id === owner ? 'owner' : role, isSelf: id === seat, hasJoined: arrived?.has(id),
    }))
  }

  #describe(): string {
    return JSON.stringify([this.name, this.role, this.state, this.#members()])
  }
}
