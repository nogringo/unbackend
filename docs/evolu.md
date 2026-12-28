# unbackend compared with Evolu

[Evolu](https://www.evolu.dev) is the closest library. It is also in TypeScript and local-first, syncs encrypted data through relays that anyone can run, and merges changes field by field. The differences, as of Evolu 8.30 (December 2026):

| | unbackend | Evolu |
|---|---|---|
| Servers | Nostr relays and Blossom servers | Evolu Relay |
| On the device | JSON documents in IndexedDB, not encrypted | SQLite, encrypted. On the web, the key is only secret if the app uses a passkey |
| Reading | One document, or a whole collection that you filter yourself | Typed SQL queries |
| History | None | Every change |
| Sharing | [Spaces](api.md#sharing), with invites and roles | Shared owners, read-write or read-only, whose keys your app hands over |
| Removing someone | The owner removes them, and the space goes on | [Access cannot be revoked](https://www.evolu.dev/docs/privacy): the data moves to a new shared owner |
| Files | Up to 100 MB each | 640 KB per change, a way to store larger ones is planned |
| Public data | [Files](api.md#public-files) and [spaces](api.md#public-spaces), if you ask for it | None, everything is encrypted |
| Getting the data back | Recovery code or Nostr signer | Recovery phrase |
| Platforms | Browsers and Node | Browsers, Node and React Native, with bindings for React, Svelte and Vue |

- **Choose Evolu** for SQL, history, a mobile app in React Native, or data that must be encrypted on the device too. It is also more mature.
- **Choose unbackend** to share with people who come and go, attach files, publish for everyone, or use servers that already exist.

Neither has had an independent security audit.
