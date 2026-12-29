# API

Everything that your app can do with unbackend. If you are new here, start with the [README](../README.md).

- [Opening](#opening)
- [Documents](#documents)
- [Conflicts](#conflicts)
- [Files](#files)
- [Sharing](#sharing)
- [Public spaces](#public-spaces)
- [Using the app on another device](#using-the-app-on-another-device)
- [On the device](#on-the-device)
- [Sync status](#sync-status)
- [Changing providers](#changing-providers)
- [Leaving](#leaving)
- [Testing](#testing)
- [Users with a Nostr identity](#users-with-a-nostr-identity), optional

## Opening

```ts
import { open, type FileValue } from 'unbackend'

type Note = { title: string; body: string; pinned?: boolean; photo?: FileValue }

const db = await open({
  app: 'com.example.notes',
  providers: [
    'wss://one.example.com', 'wss://two.example.org',        // data
    'https://files.example.com', 'https://files.example.org', // files
  ],
})
```

`app` identifies your app on the device. `providers` are the servers it starts with: see [how to choose them](../README.md#choosing-providers). There are two more options: [`storage`](#on-the-device) and [`onclose`](#leaving).

## Documents

A collection holds documents, and a document is a JSON object.

```ts
const notes = db.collection<Note>('notes')

const note = await notes.add({ title: 'Groceries', body: '' }) // random id
const settings = db.collection('settings').doc('main')         // id of your choice

await settings.set({ theme: 'dark', language: 'fr' })
await note.update({ pinned: true })
await note.update({ pinned: undefined }) // removes the field
await note.delete()

await note.get()  // { id, data } or null
await notes.all() // [{ id, data }], oldest first
```

`await` returns once the change is safe on the device. Sending it to the providers happens in the background, and resumes after a restart.

`watch` exists on collections and documents. It calls back with the current content, then after every change, whether it was made here, in another tab or on another device. It returns a function that stops it.

Reads never touch the network, except when you visit a [public space](#public-spaces). To search or sort, use the array you get back.

## Conflicts

Two devices can edit the same document while offline. unbackend merges them **field by field**: if the phone changes the title and the laptop changes the body, both changes stay. If both change the title, the latest wins.

This also works when your app saves the whole object with `set`, because only the fields that really changed count as edits.

A field is the smallest unit. Two devices that add an item to the same array overwrite each other, so give each item its own document:

```ts
// Avoid: one array, edited from several devices
await list.update({ items: [...items, 'Milk'] })

// Prefer: one document per item
await db.collection('items').add({ list: list.id, text: 'Milk' })
```

## Files

A file is the value of a field:

```ts
await note.update({ photo: await db.files.add(file) })

const { data } = (await note.get())!
if (data.photo) {
  const blob = await db.files.get(data.photo)
}
```

Files are encrypted on the device, and work offline: `add` returns once the file is safe on the device, and the upload starts when a document uses it. Every provider of files gets a copy, and gets it again if it loses it.

Unlike documents, files are downloaded only when you ask for them. The device then keeps up to 500 MB of them, and forgets the ones you did not open for the longest time, never those that no provider holds.

`get` can take a while: another device may still be sending a file that was just added, so it waits for it, up to a minute. If nobody has the file, or if no provider can be reached, it throws a `FileUnavailableError` that says what each provider answered.

`add` refuses files above 100 MB with a `FileTooLargeError`, and throws a `NoFileServerError` if none of your providers takes files.

When no document uses a file any more, unbackend deletes it from the providers after 30 days.

### Public files

An avatar, a cover image or a download can be public instead. It is stored as it is, and has an address that works in an `<img>` tag or outside your app:

```ts
const cover = await db.files.add(file, { public: true })
await article.update({ cover })

img.src = db.files.url(cover)
```

- **Public is final.** Anyone who has the address can read and copy the file. Deleting it later removes it from your providers, not from the copies.
- **The file is not modified.** Photos often contain the place and time they were taken: remove them first if your users do not expect to share them.
- **The document stays private.** The address of a file does not lead to the document that uses it.
- **The address works once the file is sent.** Before you share it, `await db.status.whenSent()`.
- **An address points to one provider.** Inside your app, `db.files.get` tries the others if it goes away. A link you shared elsewhere stops working.

There is no way to make a file public by accident: `add` encrypts unless you ask otherwise, and `url` refuses an encrypted file.

## Sharing

A space is a set of collections shared by several people. It works like `db`, with members:

```ts
const family = await db.spaces.create({ name: 'Family' })
await family.collection('groceries').add({ text: 'Milk' })

const invite = await family.invite({ name: 'Alice', role: 'editor' })
await family.status.whenSent()
const link = `https://notes.example.com/#invite=${invite}`
```

An invite works once a provider has it. `whenSent` waits for that: a moment if the device is online, or until the connection is back. Alice opens the link:

```ts
const family = await db.spaces.join(invite)
family.collection('groceries').watch(render)
```

She needs no account, and the owner does not have to be online. The space then follows her on all her devices:

```ts
await db.spaces.all()   // those she owns or joined
await db.spaces.get(id) // the one with this `id`, or null
db.spaces.watch((spaces) => showMenu(spaces.map(({ name }) => name)))
```

If the invite does not work, `join` tries for ten seconds, then throws a `SpaceUnavailableError`. Its `reason` is `missing` (no provider has this space), `excluded` (the owner removed this invite, or it is not there yet), `erased`, or `newer` (the space needs a later version of your app). If no provider answers, it throws a `NoProviderError`.

| Role | Reads | Writes | Manages members |
|---|---|---|---|
| `viewer` | yes | no | no |
| `editor` | yes | yes | no |
| Owner | yes | yes | yes |

```ts
family.role // 'owner', 'editor', 'viewer', or null for someone who was removed
await family.members.all() // [{ id, name, role, isSelf, hasJoined }]

// The owner only, on any of their devices:
await family.members.getInvite(alice.id) // the same invite, to show the link again
await family.members.update(alice.id, { role: 'viewer' })
await family.members.remove(alice.id)
await family.rename('Home')
```

The owner sees in `hasJoined` who has used their invite. It is `undefined` for the other members, who only know who belongs to the space.

`family.watch` calls back when the name, the role, the members or the state change.

- **An invite is a key.** Whoever has the link has the access, so make one per person. Put it after the `#`, which browsers do not send to the server.
- **To let a group read**, give the same `viewer` invite to everyone. To let the whole world read, make a [public space](#public-spaces).
- **A role covers a whole space.** For different rights, make several spaces.
- **Removing someone protects what comes next.** They keep what they already saw.
- **Editors are trusted.** Any of them can change or delete any document of the space, and unbackend keeps no history.

A space holds up to 99 invites at a time. A `viewer` invite can be shared with any number of people.

**Files belong to a space.** Add them with `family.files.add` and read them with `family.files.get`. They are always encrypted, and every member can read them.

**Providers belong to it too.** A space starts with those of its owner, unless you pass `providers` to `create`, and the members need nothing else. `family.providers.set([...])` moves it, and the members follow. Keep the former ones running for a month if you can: the invites you already sent start there.

**Leaving and erasing** are two different things:

```ts
await family.leave() // a member: forgets the space, on all their devices
await family.erase() // the owner: asks the providers to delete everything
```

`leave` throws a `PendingChangesError` while changes are on no provider, unless you pass `{ force: true }`. `erase` returns the same report as [`account.erase`](#leaving).

`family.state` is `open`, `removed` once the owner took the invite back, or `closed` once the owner erased the space. In the last two cases, what the device holds stays readable until the user leaves.

## Public spaces

A blog, a catalogue or the public settings of your app can be read by anyone, without an invite:

```ts
const blog = await db.spaces.create({ name: 'My blog', public: true })
await blog.collection('posts').doc('hello').set({ title: 'Hello' })

blog.address // "unbackendspace1...", to put in your app or in a link
```

A visitor opens the address:

```ts
const blog = await db.spaces.open(address)

const post = await blog.collection('posts').doc('hello').get()
blog.collection('posts').watch(render)
```

Visitors download only what they read, and keep a copy for when they are offline. Without a copy, `get` throws a `NoProviderError` when no provider answers, and `null` really means that there is no such document. The owner and the editors write as in any space.

- **The choice is made at creation**, for the whole space. To change your mind, create another space and copy the documents.
- **Public is final**, as for files. Deleted or replaced content may have been copied.
- **Files are public too**: `blog.files.add(file)` needs no option there.
- **More is visible than the content**: the names of the collections, the ids of the documents, deleted ones included, and the time of each edit. The names you give to editors are not published.
- **Do not trust what you read.** Escape it before you show it as HTML, as with any content written by others.

## Using the app on another device

```ts
const code = await db.account.recoveryCode() // "unbackendkey1..."
await db.account.restore(code)               // on the other device
```

What the second device already held is merged, not replaced.

The code is the only way back if the user loses all their devices, and nobody can reset it. Show it early, and let the user save it in their password manager.

## On the device

The data and its key are kept in IndexedDB. Your app can be open in several tabs: they share the same data, and see each other's changes at once.

A browser can delete the data of a site, and the key goes with it:

- when the device runs out of space, unless `navigator.storage.persist()` was granted. Your app can ask for it: Firefox then asks the user, the other browsers decide alone.
- in Safari, after seven days of use without a tap or a click on your site.

The recovery code brings everything back from the providers, one more reason to show it early.

Where there is no IndexedDB, in Node for instance, choose a storage. `MemoryStorage` forgets everything when the program ends, and suits tests:

```ts
import { MemoryStorage, open } from 'unbackend'

const db = await open({ app: 'com.example.notes', providers, storage: new MemoryStorage() })
```

To keep the data somewhere else, implement the `DeviceStorage` interface.

`await db.close()` stops the sync and keeps the data.

## Sync status

```ts
db.status.watch(({ connection, pending, providers }) => {
  // connection: 'online' | 'connecting' | 'offline' | 'idle'
  // pending: changes that no provider holds yet, spaces included
  // providers: [{ url, state: 'connected' | 'offline' | 'refused', reason }]
})

await db.status.whenSent() // returns once nothing is pending
```

`db.status.get()` gives the same without waiting for a change. Each space also has its own `status`, for its changes and its providers.

| `connection` | Meaning |
|---|---|
| `online` | At least one provider of data works |
| `connecting` | No provider of data has answered yet |
| `offline` | No provider of data works. unbackend goes on trying |
| `idle` | There is nothing to connect to: no provider of data was given, or a visitor is not reading anything |

`pending` counts what your users did: each document and each file is one change, however many times it was edited. Creating a space, inviting people and managing them is one more, until the providers know about it.

`whenSent` waits as long as it takes, so do not block your interface with it. It throws a `ClosedError` if the database is closed first, or if the space is gone.

A file server only appears in `providers` once unbackend had something to ask it. It is `refused` when it does not want a file, for instance because of its type or its size. The file is safe as long as another one takes it, and `pending` counts it otherwise.

## Changing providers

```ts
db.providers.get() // the ones in use
await db.providers.set(['wss://home.example.net', 'wss://two.example.org', 'https://files.example.org'])
await db.providers.set([]) // back to the ones of your app
```

The user's other devices follow. The data and the files are copied to the new providers, after a last look at the former ones for changes that only they hold. Until a provider of the new list holds every change, `pending` says so. Files take longer, so keep a former file server running for a few days. The former providers keep their copy, which is encrypted, except for public files.

The providers you passed to `open` stay the entry point for new devices, which find the others there. If you replace them in a new version of your app, keep the former ones running until your users have opened it: each device brings its data along the first time.

## Leaving

```ts
await db.account.signOut() // clears this device, refuses while changes are pending
await db.account.erase()   // clears every device, and asks every provider to delete everything
```

While changes are on no provider, `signOut` throws a `PendingChangesError`. `signOut({ force: true })` loses them.

`erase` clears the device first, then says how it went with the providers:

```ts
const { erased, waiting } = await db.account.erase()
// erased: ['wss://one.example.com'], where nothing is left
// waiting: [{ url: 'wss://two.example.org', reason: 'the connection failed' }]
```

The spaces that the user owns are erased too, since nobody could manage them any more. Those of others stay, with what the user wrote there.

The device asks the providers in `waiting` again while your app is open, for 30 days. A provider can still keep a copy without saying so, and a device that can only reach one that missed the request brings the data back.

After `signOut` or `erase`, `db` is closed, and `onclose` is called in every tab where the app is open. After an `erase`, it is also called on the other devices:

```ts
const db = await open({
  app: 'com.example.notes',
  providers,
  onclose: (reason) => location.reload(), // 'signed-out' or 'erased'
})
```

Opening again starts with a new key and no data.

## Testing

Sync and sharing can be tested in Node, without a browser. Each `open` with its own `MemoryStorage` is another device, and [nak](https://github.com/fiatjaf/nak), version 0.23 or later, plays the providers on your machine:

```sh
nak serve --blossom < /dev/null
```

Keep `< /dev/null` when a script starts it, or when it runs in the background: nak can otherwise wait for its input forever, and never start.

```ts
import { MemoryStorage, open } from 'unbackend'

const providers = ['ws://localhost:10547', 'http://localhost:10547']
const device = () => open({ app: 'com.example.notes', providers, storage: new MemoryStorage() })

const paul = await device()
const alice = await device()

const family = await paul.spaces.create({ name: 'Family' })
const invite = await family.invite({ name: 'Alice', role: 'editor' })
await family.status.whenSent()

const joined = await alice.spaces.join(invite)
await joined.collection('groceries').add({ text: 'Bread' })

// Paul receives it a moment later.
await new Promise<void>((resolve) => {
  family.collection('groceries').watch((items) => {
    if (items.some(({ data }) => data.text === 'Bread')) resolve()
  })
})

await paul.close()
await alice.close()
```

For a second device of the same user, give it the code of the first one: `await phone.account.restore(await laptop.account.recoveryCode())`.

Give your tests a time limit: `whenSent` waits forever if the providers are not running. `db.status.get().providers` then says why.

What needs only one device needs no provider either: `providers: []` keeps everything on the device, files included. Creating a space then throws a `NoProviderError`.

## Users with a Nostr identity

You can skip this section: every app works without it. [Nostr](https://github.com/nostr-protocol/nips) is the protocol that unbackend is built on, and some people already have an identity there, with a signer that keeps its key. They can connect it, and then need no recovery code:

```ts
await db.account.connect(window.nostr)
```

Any object with the methods of a browser extension ([NIP-07](https://github.com/nostr-protocol/nips/blob/master/07.md)) works, as long as it can encrypt with NIP-44. The signer is asked when the user connects, not for every change: the data has its own key, and the identity only keeps a copy of it, under the `app` that you gave to `open`.

`connect` fails if the user refuses or if none of your default providers can be reached, and then nothing changes. What the device already held is merged, as with a code. `db.account.identity()` gives the public key of the connected identity, or `null`.

On rare occasions, the signer is needed again, for instance when two devices connected the same identity while they could not see each other. `needsSigner` is then `true` in the [status](#sync-status): show a button that calls `connect` again.

To [erase](#leaving) the account, the signer must agree. After a restart, pass it: `erase({ signer: window.nostr })`. Without it, `erase` throws a `SignerNeededError`. `erase({ force: true })` goes ahead, and leaves the encrypted copy of the key behind.

An `nsec`, the secret key of a Nostr identity, is not a recovery code, and `restore` refuses it.
