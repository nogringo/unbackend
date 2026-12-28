export class DocumentNotFoundError extends Error {
  override name = 'DocumentNotFoundError'
  constructor(collection: string, id: string) {
    super(`There is no document ${collection}/${id}`)
  }
}

export class DocumentTooLargeError extends Error {
  override name = 'DocumentTooLargeError'
  constructor(collection: string, id: string) {
    super(`The document ${collection}/${id} is too large to be synced`)
  }
}

export class NotAnEditorError extends Error {
  override name = 'NotAnEditorError'
  constructor() {
    super('Only an editor of the space can change its documents')
  }
}

export class PendingChangesError extends Error {
  override name = 'PendingChangesError'
  constructor(readonly count: number) {
    super(`${count} changes are on no provider yet`)
  }
}

export class ClosedError extends Error {
  override name = 'ClosedError'
  constructor() {
    super('This database was closed, or the space left the device')
  }
}

/** Nothing could be read, or no provider accepted what had to be stored. */
export class NoProviderError extends Error {
  override name = 'NoProviderError'
  constructor(readonly providers: readonly { readonly url: string; readonly reason?: string | undefined }[]) {
    super(['No provider can be used', ...providers.map(({ url, reason }) => `${url}: ${reason ?? 'no answer'}`)].join('\n'))
  }
}

export class NotOwnerError extends Error {
  override name = 'NotOwnerError'
  constructor() {
    super('Only the owner of the space can do this')
  }
}

/** Its providers were reached, and this space cannot be opened. */
export class SpaceUnavailableError extends Error {
  override name = 'SpaceUnavailableError'
  constructor(
    /** `excluded`: the invite does not give access anymore, or not yet. */
    readonly reason: 'missing' | 'excluded' | 'erased' | 'newer',
  ) {
    super(
      {
        missing: 'No provider has this space',
        excluded: 'This invite does not give access, or not yet',
        erased: 'The owner erased this space',
        newer: 'This space needs a later version of the app',
      }[reason],
    )
  }
}

export class SignerNeededError extends Error {
  override name = 'SignerNeededError'
  constructor() {
    super('The signer of the connected identity is needed')
  }
}

export class FileTooLargeError extends Error {
  override name = 'FileTooLargeError'
  constructor(readonly limit: number) {
    super(`A file cannot be larger than ${limit / 1_000_000} MB`)
  }
}

/** The file is not on this device, and no provider gave it. */
export class FileUnavailableError extends Error {
  override name = 'FileUnavailableError'
  constructor(
    readonly providers: readonly { readonly url: string; readonly reason: string }[],
    /** A provider was reached, and does not have it. */
    readonly isMissing: boolean,
    cause?: unknown,
  ) {
    super(['This file is not available', ...providers.map(({ url, reason }) => `${url}: ${reason}`)].join('\n'), { cause })
  }
}

export class NoFileServerError extends Error {
  override name = 'NoFileServerError'
  constructor() {
    super('There is no provider for files: their address starts with https://')
  }
}
