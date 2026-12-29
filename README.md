# unbackend

**Your app has no backend of its own. It works with any.**

unbackend is a TypeScript library that stores your app's data on the device, encrypts it, keeps it in sync between the devices of each user, and lets users share it with each other. You work with collections, documents and files, [as with Firebase](#coming-from-firebase), but you do not run a server, and you do not open an account with a cloud company.

The copies go through providers: small, interchangeable servers that anyone can run. [Many of them](PROVIDERS.md) already exist, because unbackend uses [open protocols](#how-it-works) instead of a server of its own.

**[Try the demo](https://nogringo.github.io/unbackend/)**: a grocery list that several people can share. It keeps its data on public servers, which promise nothing. Its code is [in this repository](examples/groceries/README.md).

<a href="https://nogringo.github.io/unbackend/"><img src="https://raw.githubusercontent.com/nogringo/unbackend/main/docs/groceries.png" width="560" alt="The same grocery list on two phones: Paul took the milk, Alice took the bread and the coffee"></a>

> **Status: early development.** Everything described here works, but nobody outside the project has reviewed how spaces protect what they hold, and the format, described in [SPEC.md](SPEC.md), can change until version 1: do not trust it with sensitive data yet.

## Install

```sh
npm install unbackend
```

The package is an ES module with its types. It runs in Chrome and Edge 119, Firefox 121, Safari 17.4 and Node 22, or later.

## Example

```ts
import { open } from 'unbackend'

type Note = { title: string; body: string }

const db = await open({
  app: 'com.example.notes',
  providers: ['ws://localhost:10547', 'http://localhost:10547'], // data, files
})

const notes = db.collection<Note>('notes')

notes.watch((docs) => {
  console.log(docs.map((doc) => doc.data))
})

const note = await notes.add({ title: 'Groceries', body: '' })
await note.update({ body: 'Milk' })
```

There is no sign-up screen and no API key. The first `open` creates a key on the device, and the app works right away, online or not.

These two providers are on your own machine. [nak](https://github.com/fiatjaf/nak), version 0.23 or later, plays both:

```sh
nak serve --blossom
```

The example runs in a web page. In Node, you also have to [choose a storage](docs/api.md#on-the-device), and you can [test everything there](docs/api.md#testing), sharing included.

The [API](docs/api.md) page covers the rest: [conflicts](docs/api.md#conflicts), [files](docs/api.md#files), [sharing](docs/api.md#sharing), [public spaces](docs/api.md#public-spaces), [other devices](docs/api.md#using-the-app-on-another-device), [sync status](docs/api.md#sync-status) and more.

## Good fit, bad fit

No server checks or computes anything. Rules are enforced by keys and signatures, so whatever needs a referee does not fit.

| Good fit | Bad fit |
|---|---|
| Notes, tasks, habits, budgets | Stock, bookings, balances: nobody arbitrates |
| Blogs, catalogues, public pages | Finding public content without knowing its address |
| Shared lists, family or team apps | Open communities where strangers write |
| Settings, favourites, history | Unique usernames |
| Game saves | Leaderboards that must resist cheating |
| Apps that must outlive their author | Searching across the data of all users |
| Open source apps with no budget | Data you are required by law to keep |

## Who provides the backend?

Someone. It does not matter who:

- you, on a small machine or at home,
- a volunteer who runs a public server,
- a community, a school or a company, for its members,
- a paid service,
- the user, if they want to.

A provider cannot read private data, it only sees [some metadata](#limits-to-know-about). All of them speak the same protocol, so changing provider means changing a URL: the devices bring the data along.

unbackend has no default provider. A library that hardcoded one would send the traffic of every app to a few people who never agreed to it, so the choice is yours.

### Choosing providers

There are two sorts, and the address tells them apart:

- `wss://` providers hold the data,
- `https://` providers hold the files.

Take at least two of each, run by different people. [PROVIDERS.md](PROVIDERS.md) lists public servers that passed our tests, and says [what makes a good one](PROVIDERS.md#what-makes-a-good-one).

A free provider promises nothing. The device keeps a complete copy, and sends again what a provider lost.

## Coming from Firebase

| Firebase | unbackend |
|---|---|
| Firestore | [Collections and documents](docs/api.md#documents), on the device first |
| Security rules | [Spaces](docs/api.md#sharing), private or public, with owners, editors and viewers |
| Authentication | A key created silently, then [a recovery code](docs/api.md#using-the-app-on-another-device) for the other devices |
| Cloud Storage | [Files](docs/api.md#files) attached to documents, encrypted or public |
| Hosting | [Any static host](#publishing-your-app), or none |
| Functions, Cloud Messaging | Not covered |

## Publishing your app

unbackend keeps the data on the device, not the pages of your app. To open them without a network, add a service worker: the [example](examples/groceries/public/sw.js) has a short one.

Any static hosting works. The app itself can also go [without a hosting company](docs/nsite.md), on the same sort of servers as its data.

## Limits to know about

- **No provider guarantees storage.** The data is safe as long as one device or one provider still has it.
- **A lost code is final**, unless the user has another device.
- **Documents and keys are not encrypted on the device.** Malware that reads the data of the browser, or a script injected in your page, gets everything, files included. The user's key also opens what comes later, and version 1 has no way to replace it.
- **A document holds about 40 KB.** Larger content belongs in files.
- **Every device holds every document** the user has in your app. This suits thousands of documents, not millions. Visitors of a public space are not concerned.
- **Files are read whole**, in memory, and hold 100 MB at most. The device keeps up to 500 MB of them for the user's own data, and as much for each space.
- **Each space has its own connections**, one for each of its `wss://` providers. A user with 30 spaces on 2 of them opens 60.
- **Providers see metadata**: anonymous keys, which ones share a space, the number of documents and files, their approximate size and when they change. Public files and public spaces aside, they see neither the content nor the names of your collections, files or members.

## Not in version 1

- Data written by people who were not invited, such as public comments
- Several owners for one space
- Running code on a server, and push notifications
- Implementations in other languages: the format does not depend on TypeScript, so that they can share data with this one

## How it works

unbackend is built on two open protocols: a `wss://` provider is a [Nostr](https://github.com/nostr-protocol/nips) relay, and an `https://` one is a [Blossom](https://github.com/hzrd149/blossom) server. You do not need to know them to use unbackend, and neither do your users.

Each document is a Nostr event, encrypted unless its space is public, and stored on every provider. Devices compare what they hold with what each provider holds, merge the differences, and send back the result. In a space, each member signs with a key of their own, and the owner publishes the list of keys that count. The full rules, with test vectors, are in [SPEC.md](SPEC.md).

## Read more

- [API](docs/api.md): everything your app can do with unbackend
- [Groceries](examples/groceries/README.md): a complete app, without a framework
- [PROVIDERS.md](PROVIDERS.md): public servers that passed our tests, and what makes a good one
- [Publishing without a hosting company](docs/nsite.md)
- [Compared with Evolu](docs/evolu.md), the closest library
- [SPEC.md](SPEC.md): the format, with test vectors
- [CONTRIBUTING.md](CONTRIBUTING.md): how to run the tests

## License

[MIT](LICENSE)
