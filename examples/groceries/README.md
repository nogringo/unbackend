# Groceries, an example app

A grocery list to share. Several people can shop at once: touch an item, and your sticker goes on it, on everyone's screen. It needs no account, and works in a shop without a network.

It is written without a framework, so that what you read is how [unbackend](../../README.md) is used.

| To see how to | Read |
|---|---|
| open the database, show a list and follow its changes, join with a link | [src/main.ts](src/main.ts) |
| invite people, wait until the link works, see who used it, remove someone | [src/people.ts](src/people.ts) |
| edit documents, add a photo | [src/items.ts](src/items.ts), [src/photo.ts](src/photo.ts) |
| create, rename, leave and delete a list | [src/lists.ts](src/lists.ts) |
| save the recovery code, use it on another device, sign out, delete everything | [src/device.ts](src/device.ts) |
| open the page without a network | [public/sw.js](public/sw.js) |

## Try it

You need [nak](https://github.com/fiatjaf/nak), which plays the provider on your machine. Photos need version 0.23 or later.

```sh
nak serve --blossom    # in a first terminal
npm install            # in a second one, at the root of this repository
npm run example
```

Open the address it shows, add something, press Share, and open the link in a private window: you are now two people.

nak forgets everything when it stops. The app notices, and sends it all again.

### On your phone

The phone has to reach your machine through your own network, so both servers must accept other devices:

```sh
nak serve --blossom --hostname 0.0.0.0
npm run example -- --host
```

Open the address marked Network on every device, your computer included: the app looks for the provider on the machine that serves the page. There, without HTTPS, browsers do not let a page work offline or copy to the clipboard.

## Put it online

Choose [providers](../../README.md#choosing-providers), then build:

```sh
VITE_PROVIDERS="wss://one.example.com wss://two.example.org https://files.example.com" npx vite build examples/groceries
```

`examples/groceries/dist` is a static site. The [main README](../../README.md#publishing-your-app) says how to publish it.

To start your own app from this one, copy the folder, install `unbackend`, `vite` and `@fontsource/sansita`, and remove the `alias` of `vite.config.ts` and the `paths` of `tsconfig.json`.

## What it leaves out

- Everyone who is invited can edit. unbackend also has viewers.
- Lists are private. unbackend also has public spaces.
- There is no Nostr identity: a recovery code is enough here.
