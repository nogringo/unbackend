# unbackend

**Your app has no backend of its own. It works with any.**

unbackend stores your app's data on the device, encrypts it, keeps it in sync between the devices of each user, and lets users share it with each other. It handles files too. You do not run a server, and you do not open an account with a cloud company. The copies go through providers: small, interchangeable servers that anyone can run.

> **Status: early development.** Everything on this page works, but nobody outside the project has reviewed how spaces protect what they hold, and the format, described in [SPEC.md](SPEC.md), can change until version 1: do not trust it with sensitive data yet.

## Install

```sh
npm install unbackend
```

The package is an ES module with its types. It runs in Chrome and Edge 119, Firefox 121, Safari 17.4 and Node 22, or later.

## Example

```ts
import { open } from 'unbackend'

type Note = { title: string; body: string; pinned?: boolean }

const db = await open({
  app: 'com.example.notes',
  providers: [
    'wss://one.example.com', 'wss://two.example.org',        // data
    'https://files.example.com', 'https://files.example.org', // files
  ],
})

const notes = db.collection<Note>('notes')

const note = await notes.add({ title: 'Groceries', body: '' })
await note.update({ body: 'Milk' })

const stop = notes.watch((docs) => {
  render(docs.map((doc) => doc.data.title))
})
```

There is no sign-up screen and no API key. The first `open` creates a key on the device, and the app works right away, online or not.

For a complete app, see the [grocery list](examples/groceries/README.md) that several people can share. You can [try it online](https://nogringo.github.io/unbackend/): it keeps its data on public servers, which promise nothing.

## Coming from Firebase

| Firebase | unbackend |
|---|---|
| Firestore | Collections and documents, on the device first |
| Security rules | Spaces, private or public, with owners, editors and viewers |
| Authentication | A key created silently, then a recovery code or a Nostr signer |
| Cloud Storage | Files attached to documents, encrypted or public |
| Hosting | [nsite](#publishing-your-app) |
| Functions, Cloud Messaging | Not covered |

The main difference: no server checks or computes anything. Rules are enforced by keys and signatures, so whatever needs a referee does not fit. See [Good fit, bad fit](#good-fit-bad-fit).

## Compared with Evolu

[Evolu](https://www.evolu.dev) is the closest library. It is also in TypeScript and local-first, syncs encrypted data through relays that anyone can run, and merges changes field by field. The differences, as of Evolu 8.30 (December 2026):

| | unbackend | Evolu |
|---|---|---|
| Servers | Nostr relays and Blossom servers | Evolu Relay |
| On the device | JSON documents in IndexedDB, not encrypted | SQLite, encrypted. On the web, the key is only secret if the app uses a passkey |
| Reading | One document, or a whole collection that you filter yourself | Typed SQL queries |
| History | None | Every change |
| Sharing | [Spaces](#sharing), with invites and roles | Shared owners, read-write or read-only, whose keys your app hands over |
| Removing someone | The owner removes them, and the space goes on | [Access cannot be revoked](https://www.evolu.dev/docs/privacy): the data moves to a new shared owner |
| Files | Up to 100 MB each | 640 KB per change, a way to store larger ones is planned |
| Public data | [Files](#public-files) and [spaces](#public-spaces), if you ask for it | None, everything is encrypted |
| Getting the data back | Recovery code or Nostr signer | Recovery phrase |
| Platforms | Browsers and Node | Browsers, Node and React Native, with bindings for React, Svelte and Vue |

- **Choose Evolu** for SQL, history, a mobile app in React Native, or data that must be encrypted on the device too. It is also more mature.
- **Choose unbackend** to share with people who come and go, attach files, publish for everyone, or use servers that already exist.

Neither has had an independent security audit.

## Who provides the backend?

Someone. It does not matter who:

- you, on a small machine or at home,
- a volunteer who runs a public server,
- a community, a school or a company, for its members,
- a paid service,
- the user, if they want to.

A provider only sees encrypted data, and every provider speaks the same protocol. Changing provider means changing a URL: the devices bring the data along.

unbackend has no default provider. A library that hardcoded one would send the traffic of every app to a few people who never agreed to it, so the choice is yours.

### Choosing providers

Take at least two of each sort, run by different people. [PROVIDERS.md](PROVIDERS.md) lists public servers that passed our tests, and when.

A `wss://` provider holds the data. It is a [Nostr](https://github.com/nostr-protocol/nips) relay, and a good one for unbackend:

- accepts events of kinds 30078 and 30079 from keys it does not know,
- keeps them: some public relays delete them after a few weeks,
- sends at least 100 events per request,
- supports fast comparison ([NIP-77](https://github.com/nostr-protocol/nips/blob/master/77.md)) and full erasure ([NIP-62](https://github.com/nostr-protocol/nips/blob/master/62.md)).

An `https://` provider holds the files. It is a [Blossom](https://github.com/hzrd149/blossom) server, and a good one for unbackend:

- accepts files of any type from keys it does not know. Several public servers only take images: they work for public pictures, not for encrypted files.
- keeps them. The [reference server](https://github.com/hzrd149/blossom-server), unless its owner changes the settings, deletes what nobody asked for during a week. unbackend asks for each file every three days, but only while your app is open somewhere.
- lets web pages upload and delete, and not only read.

For development, `nak serve --blossom` starts a relay and a file server on your machine: use `ws://localhost:10547` and `http://localhost:10547`. Web pages can only send files to a recent version: 0.23 works, 0.19 does not.

A free provider promises nothing. The device keeps a complete copy, and sends again what a provider lost.

## API

### Documents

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

### Conflicts

Two devices can edit the same document while offline. unbackend merges them **field by field**: if the phone changes the title and the laptop changes the body, both changes stay. If both change the title, the latest wins.

This also works when your app saves the whole object with `set`, because only the fields that really changed count as edits.

A field is the smallest unit. Two devices that add an item to the same array overwrite each other, so give each item its own document:

```ts
// Avoid: one array, edited from several devices
await list.update({ items: [...items, 'Milk'] })

// Prefer: one document per item
await db.collection('items').add({ list: list.id, text: 'Milk' })
```

### Files

A file is the value of a field:

```ts
await note.update({ photo: await db.files.add(file) })

const { data } = (await note.get())!
const blob = await db.files.get(data.photo)
```

Files are encrypted on the device, and work offline: `add` returns once the file is safe on the device, and the upload starts when a document uses it. Every provider of files gets a copy, and gets it again if it loses it.

Unlike documents, files are downloaded only when you ask for them. The device then keeps up to 500 MB of them, and forgets the ones you did not open for the longest time, never those that no provider holds.

`get` can take a while: another device may still be sending a file that was just added, so it waits for it, up to a minute. If nobody has the file, or if no provider can be reached, it throws a `FileUnavailableError` that says what each provider answered.

`add` refuses files above 100 MB with a `FileTooLargeError`, and throws a `NoFileServerError` if none of your providers takes files.

When no document uses a file any more, unbackend deletes it from the providers after 30 days.

#### Public files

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

### Sharing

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

### Public spaces

A blog, a catalogue or the public settings of your app can be read by anyone, without an invite:

```ts
const blog = await db.spaces.create({ name: 'My blog', public: true })
await blog.collection('posts').doc('hello').set({ title: 'Hello' })

blog.address // "naddr1...", to put in your app or in a link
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

### Using the app on another device

```ts
const code = await db.account.recoveryCode() // "nsec1..."
await db.account.restore(code)               // on the other device
```

What the second device already held is merged, not replaced.

The code is the only way back if the user loses all their devices, and nobody can reset it. Show it early, and let the user save it in their password manager.

Users who already have a Nostr identity can connect their signer instead, and need no code:

```ts
await db.account.connect(window.nostr)
```

Any object with the methods of a browser extension ([NIP-07](https://github.com/nostr-protocol/nips/blob/master/07.md)) works, as long as it can encrypt with NIP-44. The signer is asked when the user connects, not for every change: the data has its own key, and the identity only keeps a copy of it.

`connect` fails if the user refuses or if none of your default providers can be reached, and then nothing changes. What the device already held is merged, as with a code. `db.account.identity()` gives the public key of the connected identity, or `null`.

On rare occasions, the signer is needed again, for instance when two devices connected the same identity while they could not see each other. `needsSigner` is then `true` in the [status](#sync-status): show a button that calls `connect` again.

### On the device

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

### Sync status

```ts
db.status.watch(({ connection, pending, providers, needsSigner }) => {
  // connection: 'online' | 'connecting' | 'offline' | 'idle'
  // pending: changes that no provider holds yet, spaces included
  // providers: [{ url, state: 'connected' | 'offline' | 'refused', reason }]
  // needsSigner: call account.connect again
})

await db.status.whenSent() // returns once nothing is pending
```

`db.status.get()` gives the same without waiting for a change. Each space also has its own `status`, for its changes and its providers.

| `connection` | Meaning |
|---|---|
| `online` | At least one relay works |
| `connecting` | No relay has answered yet |
| `offline` | No relay works. unbackend goes on trying |
| `idle` | There is nothing to connect to: no relay was given, or a visitor is not reading anything |

`pending` counts what your users did: each document and each file is one change, however many times it was edited. Creating a space, inviting people and managing them is one more, until the providers know about it.

`whenSent` waits as long as it takes, so do not block your interface with it. It throws a `ClosedError` if the database is closed first, or if the space is gone.

A file server only appears in `providers` once unbackend had something to ask it. It is `refused` when it does not want a file, for instance because of its type or its size. The file is safe as long as another one takes it, and `pending` counts it otherwise.

### Changing providers

```ts
db.providers.get() // the ones in use
await db.providers.set(['wss://home.example.net', 'wss://two.example.org', 'https://files.example.org'])
await db.providers.set([]) // back to the ones of your app
```

The user's other devices follow. The data and the files are copied to the new providers, after a last look at the former ones for changes that only they hold. Until a provider of the new list holds every change, `pending` says so. Files take longer, so keep a former file server running for a few days. The former providers keep their copy, which is encrypted, except for public files.

The providers you passed to `open` stay the entry point for new devices, which find the others there. If you replace them in a new version of your app, keep the former ones running until your users have opened it: each device brings its data along the first time.

### Leaving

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

If an identity is connected, its signer must agree. After a restart, pass it: `erase({ signer: window.nostr })`. Without it, `erase` throws a `SignerNeededError`. `erase({ force: true })` goes ahead, and leaves the encrypted copy of the key behind.

After `signOut` or `erase`, `db` is closed, and `onclose` is called in every tab where the app is open. After an `erase`, it is also called on the other devices:

```ts
const db = await open({
  app: 'com.example.notes',
  providers,
  onclose: (reason) => location.reload(), // 'signed-out' or 'erased'
})
```

Opening again starts with a new key and no data.

## Publishing your app

unbackend keeps the data on the device, not the pages of your app. To open them without a network, add a service worker: the [example](examples/groceries/public/sw.js) has a short one.

The app itself can go without a hosting company too. An [nsite](https://github.com/nostr-protocol/nips/blob/master/5A.md) is a static site stored on relays and Blossom servers, and [nsyte](https://jsr.io/@nsyte/cli) publishes it:

```sh
nsyte init
nsyte deploy ./dist
```

The site is signed with a Nostr key of yours, which has nothing to do with the keys of your users. For a single-page app, set `"fallback": "/index.html"` in `.nsite/config.json`.

Visitors open it through a gateway, a website that serves nsites. If one closes, another shows the same app at another address. Browsers tie local data to the address, so the app starts empty there: users get their data back with their recovery code or their identity.

unbackend does not depend on nsite. Any static hosting works.

## Good fit, bad fit

| Good fit | Bad fit |
|---|---|
| Notes, tasks, habits, budgets | Stock, bookings, balances: nobody arbitrates |
| Blogs, catalogues, public pages | Finding public content without knowing its address |
| Shared lists, family or team apps | Open communities where strangers write |
| Settings, favourites, history | Unique usernames |
| Game saves | Leaderboards that must resist cheating |
| Apps that must outlive their author | Searching across the data of all users |
| Open source apps with no budget | Data you are required by law to keep |

## Limits to know about

- **No provider guarantees storage.** The data is safe as long as one device or one provider still has it.
- **A lost code is final**, unless the user has another device or connected an identity.
- **Documents and keys are not encrypted on the device.** Malware that reads the data of the browser, or a script injected in your page, gets everything, files included. The user's key also opens what comes later, and version 1 has no way to replace it.
- **A document holds about 40 KB.** Larger content belongs in files.
- **Every device holds every document** the user has in your app. This suits thousands of documents, not millions. Visitors of a public space are not concerned.
- **Files are read whole**, in memory, and hold 100 MB at most. The device keeps up to 500 MB of them for the user's own data, and as much for each space.
- **Each space has its own connections**, one for each of its relays. A user with 30 spaces on 2 relays opens 60 of them.
- **Providers see metadata**: anonymous keys, which ones share a space, the number of documents and files, their approximate size and when they change. Public files and public spaces aside, they see neither the content nor the names of your collections, files or members.

## Not in version 1

- Data written by people who were not invited, such as public comments
- Several owners for one space
- Running code on a server, and push notifications
- Implementations in other languages: the format does not depend on TypeScript, so that they can share data with this one

## How it works

Each document is a Nostr event, encrypted unless its space is public, and stored on every provider. Devices compare what they hold with what each provider holds, merge the differences, and send back the result. In a space, each member signs with a key of their own, and the owner publishes the list of keys that count. The full rules, with test vectors, are in [SPEC.md](SPEC.md).

## Development

```sh
npm install
npm test
npm run build
npm run example # the grocery list, with `nak serve --blossom` in another terminal
```

Part of the tests are simulations: they play random scenarios with several devices, wrong clocks, connections that drop, relays and file servers that fail, lie, limit or lose everything, tabs that are killed, disks that are full, devices that are lost, users who change providers, connect an identity or erase everything, people who join a space, leave it or are removed from it, then check that nobody lost an edit, reads something else, reads what was written after they were removed or gets erased data back. Other tests break a rule on purpose, to check that the simulations notice. By default, each simulation plays 50 to 1,000 scenarios, and `SIM_RUNS=20000 npm test` plays twenty times more.

The tests with a real relay start [nak](https://github.com/fiatjaf/nak) on your machine, and are skipped if it is not installed. With Docker, `STRFRY_IMAGE=ghcr.io/hoytech/strfry:latest npm test` also runs them with [strfry](https://github.com/hoytech/strfry), and `BLOSSOM_IMAGE=ghcr.io/hzrd149/blossom-server:latest npm test` runs those of files with the reference server. The tests in a browser also need `nak`, and use Chrome and Firefox if they are installed, without a window and with an empty profile. No test uses a public server.

The tests read the test vectors from `SPEC.md` itself, so the code and the specification cannot drift apart unnoticed.

## License

[MIT](LICENSE)
