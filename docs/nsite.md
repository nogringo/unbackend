# Publishing without a hosting company

Any static hosting works for an app made with unbackend. This page is for those who want to do without a hosting company too.

An [nsite](https://github.com/nostr-protocol/nips/blob/master/5A.md) is a static site stored on the same sort of servers as the data of your app: [Nostr](https://github.com/nostr-protocol/nips) relays and [Blossom](https://github.com/hzrd149/blossom) servers. [nsyte](https://jsr.io/@nsyte/cli) publishes it:

```sh
nsyte init
nsyte deploy ./dist
```

The site is signed with a Nostr key of yours, which has nothing to do with the keys of your users. For a single-page app, set `"fallback": "/index.html"` in `.nsite/config.json`.

Visitors open it through a gateway, a website that serves nsites. If one closes, another shows the same app at another address. Browsers tie local data to the address, so the app starts empty there: users get their data back with their [recovery code](api.md#using-the-app-on-another-device).
