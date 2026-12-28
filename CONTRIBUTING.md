# Contributing

```sh
npm install
npm test
npm run build
npm run example # the grocery list, with `nak serve --blossom` in another terminal
```

## Tests

Part of the tests are simulations: they play random scenarios with several devices, wrong clocks, connections that drop, relays and file servers that fail, lie, limit or lose everything, tabs that are killed, disks that are full, devices that are lost, users who change providers, connect an identity or erase everything, people who join a space, leave it or are removed from it, then check that nobody lost an edit, reads something else, reads what was written after they were removed or gets erased data back. Other tests break a rule on purpose, to check that the simulations notice. By default, each simulation plays 50 to 1,000 scenarios, and `SIM_RUNS=20000 npm test` plays twenty times more.

The tests with a real relay start [nak](https://github.com/fiatjaf/nak) on your machine, and are skipped if it is not installed. With Docker, `STRFRY_IMAGE=ghcr.io/hoytech/strfry:latest npm test` also runs them with [strfry](https://github.com/hoytech/strfry), and `BLOSSOM_IMAGE=ghcr.io/hzrd149/blossom-server:latest npm test` runs those of files with the reference server. The tests in a browser also need `nak`, and use Chrome and Firefox if they are installed, without a window and with an empty profile. No test uses a public server.

The tests read the test vectors from `SPEC.md` itself, so the code and the specification cannot drift apart unnoticed.

## Publishing a version

```sh
npm version minor # or patch: changes package.json, commits, and creates the tag
git push --follow-tags
```

The CI publishes the tag on npm once all the tests pass, those with real servers and browsers included. npm trusts the workflow itself, so there is no token to keep.
