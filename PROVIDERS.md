# Public servers that work with unbackend

Tested on **2026-12-28**, from one place, with unbackend at commit `84f8479`. Public servers change their rules without notice, so check the date, and try yours before you rely on it.

This is not a list of defaults, and nobody here agreed to host your app. These servers suit a demo, a prototype or a small personal app. Before you send them the users of a real one, ask the people who run them, or [run your own](README.md#who-provides-the-backend).

What a day of tests cannot tell is **how long a server keeps the data**. Except where this page says so, we found no promise about it.

## Which ones to take

Take at least two of each sort, run by different people. The same name often means the same people: `relay.ditto.pub` and `blossom.ditto.pub`, for instance. We played a whole scenario on this set, files included:

```ts
providers: [
  'wss://relay.ditto.pub', 'wss://relay.nostr.net', 'wss://relay.primal.net',
  'https://nostr.download', 'https://blossom.dreamith.to', 'https://files.sovbit.host',
]
```

## What makes a good one

If you look elsewhere or run your own, this is what to check.

A `wss://` provider is a [Nostr](https://github.com/nostr-protocol/nips) relay. A good one for unbackend:

- accepts events of kinds 30078 and 30079 from keys it does not know,
- keeps them: some public relays delete them after a few weeks,
- sends at least 100 events per request,
- supports fast comparison ([NIP-77](https://github.com/nostr-protocol/nips/blob/master/77.md)) and full erasure ([NIP-62](https://github.com/nostr-protocol/nips/blob/master/62.md)).

An `https://` provider is a [Blossom](https://github.com/hzrd149/blossom) server. A good one for unbackend:

- accepts files of any type from keys it does not know. Several public servers only take images: they work for public pictures, not for encrypted files.
- keeps them. The [reference server](https://github.com/hzrd149/blossom-server), unless its owner changes the settings, deletes what nobody asked for during a week. unbackend asks for each file every three days, but only while your app is open somewhere.
- lets web pages upload and delete, and not only read.

## Relays

They hold the data (`wss://`). We tried 138 of them, and these 58 passed everything: store a private space, let a second person join and write, bring everything back on a new device, and erase it.

"Listed by" counts the people who name the relay in their Nostr profile, out of the 21,407 that we read. A relay that many people use is less likely to disappear unnoticed. One that few people list may be the personal server of someone: ask first.

| Relay | Listed by | Fast comparison (NIP-77) | Full erasure (NIP-62) | Good to know |
|---|---|---|---|---|
| `wss://relay.ditto.pub` | 3,763 | yes | yes | |
| `wss://relay.dreamith.to` | 472 | yes | yes | |
| `wss://relay.gulugulu.moe` | 118 | yes | yes | |
| `wss://relay.nostrcheck.me` | 118 | yes | yes | Runs nostrcheck-server, see below |
| `wss://nostr-01.uid.ovh` | 58 | yes | yes | |
| `wss://syb.lol` | 57 | yes | yes | Says that it is the relay of one person |
| `wss://nostr.computingcache.com` | 55 | yes | yes | |
| `wss://nostr.bond` | 42 | yes | yes | Works with one device at a time, failed each time that three came together |
| `wss://relay.nostriches.club` | 28 | yes | yes | Runs nostrcheck-server, see below |
| `wss://relay.nostr-check.me` | 27 | yes | yes | Runs nostrcheck-server, see below |
| `wss://relay.cyberguy.fyi` | 25 | yes | yes | |
| `wss://relay.nostrverse.net` | 23 | yes | yes | Runs nostrcheck-server, see below |
| `wss://relay.haruki7049.dev` | 18 | yes | yes | |
| `wss://relay.npubhaus.com` | 18 | yes | yes | Runs nostrcheck-server, see below |
| `wss://n.kojira.io` | 11 | yes | yes | |
| `wss://nostrcheck.me` | 9 | yes | yes | Runs nostrcheck-server, see below |
| `wss://relay.plebchain.club` | 8 | yes | yes | Runs nostrcheck-server, see below |
| `wss://offchain.pub` | 4,760 | yes | no | Failed once out of three tests, when a new device had to bring everything back |
| `wss://nostr.data.haus` | 2,187 | yes | no | |
| `wss://relay.nostr.net` | 1,147 | yes | no | Sends 100 events per request, the least that unbackend accepts |
| `wss://purplerelay.com` | 610 | yes | no | |
| `wss://relay.nostrfeed.com` | 324 | yes | no | |
| `wss://no.str.cr` | 313 | yes | no | Says that it is for Costa Rica |
| `wss://relay.libernet.app` | 186 | yes | no | |
| `wss://relay.nostr.wirednet.jp` | 170 | yes | no | |
| `wss://nostr.azzamo.net` | 150 | yes | no | Also has paid plans |
| `wss://fanfares.nostr1.com` | 137 | yes | no | |
| `wss://relay.shadowbip.com` | 94 | yes | no | |
| `wss://relay.satlantis.io` | 87 | yes | no | |
| `wss://temp.iris.to` | 81 | yes | no | |
| `wss://chat-relay.zap-work.com` | 79 | yes | no | |
| `wss://x.kojira.io` | 79 | yes | no | |
| `wss://relay.nostrhub.fr` | 75 | yes | no | |
| `wss://relay.samt.st` | 75 | yes | no | |
| `wss://relay.qstr.app` | 73 | yes | no | |
| `wss://strfry.bonsai.com` | 71 | yes | no | |
| `wss://relay.bnos.space` | 68 | yes | no | |
| `wss://testr.nymble.world` | 68 | yes | no | |
| `wss://relay.wavlake.com` | 68 | yes | no | Relay of a music service |
| `wss://vault.iris.to` | 67 | yes | no | |
| `wss://nostr.liberty.fans` | 66 | yes | no | |
| `wss://relay.mccormick.cx` | 66 | yes | no | |
| `wss://schnorr.me` | 66 | yes | no | |
| `wss://relay.agentry.com` | 65 | yes | no | Says that it is for AI agents |
| `wss://relay.angor.io` | 63 | yes | no | |
| `wss://public.crostr.com` | 61 | yes | no | |
| `wss://relay.fundstr.me` | 61 | yes | no | Says that it is for the Fundstr app |
| `wss://nostrelay.circum.space` | 60 | yes | no | |
| `wss://relay.nostu.be` | 60 | yes | no | |
| `wss://ribo.us.nostria.app` | 9 | yes | no | |
| `wss://relay.divine.video` | 183 | no | yes | |
| `wss://relay.piazza.today` | 16 | no | yes | Says that it is for the community of Piazza Today |
| `wss://relay.duck1123.com` | 15 | no | yes | |
| `wss://relay.primal.net` | 7,875 | no | no | |
| `wss://relay.snort.social` | 2,231 | no | no | Says that it works in memory: do not make it the only one |
| `wss://nostr-01.yakihonne.com` | 1,825 | no | no | Says that it is mainly for long articles |
| `wss://nostr.sathoarder.com` | 110 | no | no | |
| `wss://nostr-02.yakihonne.com` | 96 | no | no | Says that it is mainly for long articles |

Without NIP-77, a device reads everything again each time it connects. Without NIP-62, unbackend deletes the documents one by one, which worked on all of them.

Seven of these relays run nostrcheck-server. When we tried them all at once, six refused us for sending too many messages. One by one, they all passed. Do not take several of them.

## File servers

They hold the files (`https://`). We tried 67 of them. These 14 store encrypted files from people they do not know, let web pages upload and delete, took a file of 10 MB, and deleted what we sent. "Listed by" is out of 10,889 people here.

| Server | Listed by | Public pictures too | Good to know |
|---|---|---|---|
| `https://blossom.ditto.pub` | 1,877 | yes | |
| `https://blossom.dreamith.to` | 1,334 | yes | |
| `https://blossom.nmail.li` | 1,326 | no | Refuses pictures, unless they are encrypted |
| `https://nostr.download` | 806 | yes | Needs unbackend at commit `84f8479` or later |
| `https://blossom.jumble.social` | 716 | yes | 20 MB per file and 30 uploads per hour. A deleted file can stay visible for some seconds, so `erase` first reports it as waiting |
| `https://files.sovbit.host` | 373 | yes | |
| `https://blossom.data.haus` | 315 | yes | May keep files for a short time only, see below |
| `https://milo.nostria.app` | 57 | yes | |
| `https://mibo.nostria.app` | 43 | yes | |
| `https://blssm.us` | 30 | yes | |
| `https://cherry.cyberguy.fyi` | 8 | yes | |
| `https://armada.fossforall.com` | 5 | no | Runs for the Armada app. Refuses pictures, unless they are encrypted |
| `https://weft-1.vinney.xyz` | 4 | yes | May keep files for a short time only, see below |
| `https://blossom.sector01.com` | 1 | yes | May keep files for a short time only, see below |

Three of them publish how many files they hold, and how many of those came in the last 24 hours: 6,189 out of 12,744 for `blossom.data.haus`, 2,262 out of 3,667 for `blossom.sector01.com`, and 1,530 out of 3,787 for `weft-1.vinney.xyz`. When so much of what a server holds is from today, it is either new or quick to delete. unbackend sends a missing file again, but only while a device that has it is open.

These take pictures only, which is enough for [public files](docs/api.md#public-files): `blossom.primal.net`, `blossom.yakihonne.com`, `blossom.band`, `nostr.media`, `cdn.nostrcheck.me`, `24242.io`, `blossom.nostr.build`, `nostrcheck.me`, `primal.bostr.online`, `node.veeu.me`.

## Those that did not work

### Relays

- **They delete after a while:** `relay.nostr.com` passed everything, but says that it removes events 30 days after their date.
- **They erase, but not always at once:** `relay.nmail.li` passed the rest. An erasure can stay waiting until the app opens again.
- **They need a later version than the one of these tests:** `nostr-relay.xbytez.io`, `relay.minibolt.info`, `nostr.wecsats.io`, `nostr-relay.corb.net`, `relay.illuminodes.com`. They run nostr-rs-relay, which did not answer the way unbackend subscribed. They passed everything on the same day once this was changed.
- **They refuse unbackend, or people they do not know:** `relay.coinos.io`, `relay.fountain.fm`, `nostrrelay.win`, `relay.momostr.pink`, `relay.nostr.org.tr`, `relay.nostrdvm.com`, `nostr.oxtr.dev`, `relay.kyrn.app`, `relay.nos.social`, `relay.nostr.info`, `relay.noderunners.network`, `relay.nostromo.social`, `hotrightnow.nostr1.com`, `inbox.azzamo.net`, `nostr.easydns.ca`, `nexus.libernet.app`, `njump.me`, `sendit.nosflare.com`, `pyramid.fiatjaf.com`, `xmr.usenostr.org`, `nostr.glowers.club`, `140.f7z.io`, `nostr.einundzwanzig.space`, `btc.klendazu.com`, `nostr-verif.slothy.win`, `yabu.me`. The last one refuses some countries.
- **Too strict on the number of requests:** `nostr.bitcoiner.social`, `bitcoiner.social` store everything, but erasing did not finish.
- **They store, but a second person or a new device did not find or change the data:** `nostr.stakey.net`, `relay.crovaxon.de`, `search.brainstorm.world`, `top.testrelay.top`.
- **Cause unknown:** `dragon-orange.exe.xyz`, `relay.nostrmap.net`.
- **We could not connect**, although public monitors saw them up in the last two days: `relay.damus.io`, `nostr.mom`, `relay.mostr.pub`, `relay.0xchat.com`, `nostr.twinkle.lol`, `relay.beginningend.com`, `relay.dwadziesciajeden.pl`. The first one banned our address for too many requests.
- **Down, or no answer:** `nostr-pub.wellorder.net`, `nostr21.com`, `nostr.fmt.wiz.biz`, `relayable.org`, `relay.nostr.band`, `nostrelites.org`, `wot.nostr.party`, `relay.nostr.bg`, `nostr.cercatrova.me`, `lightningrelay.com`, `relay.westernbtc.com`, `relay.wisp.talk`, `at.nostrworks.com`, `nostr.semisol.dev`, `ir.purplerelay.com`, `nostrrelay.com`, `nostr.roundrockbitcoiners.com`, `primal.net`, `relay.nquiz.io`, `libretechsystems.nostr1.com`, `auth.nostr1.com`, `relay.current.fyi`, `r.kojira.io`, `relay-jp.nostr.wirednet.jp`, `nostr.vulpem.com`, `brb.io`, `relay.nostr.com.au`, `nostr-relay.derekross.me`, `nostr.tac.lol`, `nostr.bitcoinplebs.de`, `nostr-pub.semisol.dev`, `nostr-02.uid.ovh`.

### File servers

- **They delete after a while:** `0x0.oslim.dev`, `0x0.happytavern.co` passed everything, but say that nothing there is permanent.
- **They only serve their own users, or take no uploads:** `cdn.hzrd149.com`, `blossom.scrollworks.ai`, `nostrmedia.com`, `cdn.satellite.earth`, `nostr.glowers.club`, `media.poster.place`, `blossom.f7z.io`, `blossom.einundzwanzig.space`, `nsite.run`, `magnitude.vectorapp.io`, `media.libernet.app`, `spatia-arcana.com`, `blossom.azzamo.net`, `blossom.kosmos.org`, `bloom.czas.live`, `band.bostr.online`, `basspistol.org`, `blossom.formstr.app`, `aegis.relayted.de`, `threenine.blossom.band`, `cladoniausercontent.com`, `blossom.circum.space`, `bignot.es`, `img.sprovoost.nl`, `blossom.edufeed.org`, `media.nostr.org.tr`, `nosto.re`, `blossom.nostr.hu`.
- **Cause unknown:** `blossom.azzamo.media`, `blossom.oslim.dev`, `blossom.happytavern.co`. The problem may be on either side.
- **Down, or not a file server for apps:** `otherstuff.shaving.kiwi`, `pomf2.lain.la`, `nostr.build`, `cdn.sovbit.host`, `files.v0l.io`, `void.cat`, `blossoml3001.site`, `loratu.bitcointxoko.com`, `blossom-01.uid.ovh`, `blossom-02.uid.ovh`.

## What we did not try

The names come from what people list in their Nostr profile. We left out the relays that say they are paid, those that say they serve one use, such as search or profiles, and hundreds that fewer than 60 people list. If a server is not on this page, that says nothing against it.
