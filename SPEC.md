# unbackend specification

Version 1, draft: anything here can still change.

This document defines how an app's data is stored on Nostr relays and Blossom servers, merged between the devices of one user, and shared between users. It does not depend on a programming language: two implementations that follow it can share the same data.

MUST, SHOULD and MAY are used as in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

## 1. Terms

- **Document**: a JSON object with an id, in a collection.
- **State**: a document with the information needed to merge it (section 4).
- **Data key**: the Nostr key pair that signs and encrypts the data of one user in one app.
- **Provider**: a server that stores the data. A `wss://` provider is a Nostr relay and holds documents. An `https://` provider is a [Blossom](https://github.com/hzrd149/blossom) server and holds files. Without more precision, sections 7 and 8 speak of the first sort. For development on one machine, `ws://` and `http://` are accepted too.
- **Default providers**: the ones the app is configured with.
- **Event**: a Nostr event, as in [NIP-01](https://github.com/nostr-protocol/nips/blob/master/01.md).
- **Space**: a set of documents shared by several users, or public (section 10).
- **Seat**: a place in a space, with its own key pair and role.

Sections 2 to 8 describe the documents of a single user. Section 10 says what changes in a space.

## 2. Keys

### 2.1 Data key

A data key is a random secp256k1 key pair. It MUST NOT be used by two apps, and MUST NOT be the user's Nostr identity: a leak then exposes one app, and a signer is not asked to approve every change.

A device creates a data key the first time the app opens, without network and without asking the user.

The **recovery code** is the secret key encoded in Bech32m ([BIP-350](https://github.com/bitcoin/bips/blob/master/bip-0350.mediawiki)) with the prefix `unbackendkey`. It is not an `nsec`, so that nobody mistakes it for an identity. For the same reason, an implementation MUST refuse an `nsec` where it expects a recovery code: the user would be giving the key of their identity to one app.

### 2.2 Changing data key

A device changes data key when the user enters a recovery code or connects an identity (section 11). It keeps its local states, adopts the new key, and syncs under it as if each local state had just been edited. Merging makes this safe in any order.

It also stores when it adopted the key: section 13 needs this time to tell what a request to erase is about.

It keeps the former secret keys on the device, for one use only: deleting what they sent, files (sections 9.3 and 9.5) and documents (section 13). It MUST NOT sign documents with them, nor share them with other devices.

### 2.3 Address key

The address key hides collection names and document ids from providers:

```text
address_key = HKDF-SHA256(ikm = secret key (32 bytes), salt = "unbackend/v1", info = "address", length = 32)
address     = hex(HMAC-SHA256(address_key, collection || 0x00 || id))
```

Strings are encoded in UTF-8, without normalization. The result is 64 lowercase hex characters. All the devices of a user compute the same address for the same document, including when two of them create it offline.

## 3. Event

Each document is one addressable event of kind `30078` ([NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md)), signed by the data key:

```json
{
  "kind": 30078,
  "pubkey": "<data public key>",
  "created_at": 1798459200,
  "tags": [["d", "<address>"]],
  "content": "<state, encrypted>"
}
```

- `content` is the state serialized as JSON, encrypted with [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md) from the data key to itself.
- The event MUST NOT carry any other tag. In particular, nothing in it names the app.
- The serialized state MUST NOT exceed 40,960 bytes. NIP-44 pads the next size up to 49,152 bytes, which makes a message of 66,056 bytes, and common relays refuse events above 65,536.

A reader MUST ignore an event unless its id and signature are valid, its `pubkey` is the data key, its content decrypts to a valid state, and its `d` tag is the address of the collection and id found inside.

## 4. State

```json
{
  "v": 1,
  "collection": "notes",
  "id": "k3f9",
  "created": "01a2bc8592000000a1a1a1a1a1a1a1a1",
  "deleted": "01a2bc85b5280000a1a1a1a1a1a1a1a1",
  "fields": {
    "title": ["01a2bc85a5880000b2b2b2b2b2b2b2b2", "Food"],
    "draft": ["01a2bc85a5880001b2b2b2b2b2b2b2b2"]
  }
}
```

| Member | Required | Meaning |
|---|---|---|
| `v` | yes | Version of this format, `1` |
| `collection` | yes | 1 to 64 characters among `A-Z a-z 0-9 _ -`. Names that start with `$` are reserved for this specification |
| `id` | yes | 1 to 256 bytes of UTF-8, without U+0000 |
| `created` | yes | Stamp of the latest creation |
| `deleted` | no | Stamp of the latest deletion |
| `fields` | yes | One entry per field: `[stamp, value]`, or `[stamp]` for a removed field |

A value is any JSON value within the limits of [I-JSON](https://www.rfc-editor.org/rfc/rfc7493). `null` is a value, not a removal. Values are atomic: objects and arrays are never merged inside. Objects and arrays MUST NOT be nested more than 100 levels deep in a value, and a state that breaks this limit is invalid: a crafted document could otherwise crash every reader.

A document **exists** when `deleted` is absent or `created` is greater than `deleted`. Its content is then the fields that have a value.

### 4.1 Stamps

A stamp orders the edits of all devices. It is a string of 32 lowercase hex characters:

| Characters | Content |
|---|---|
| 1 to 12 | Milliseconds since the Unix epoch |
| 13 to 16 | Counter |
| 17 to 32 | Writer id |

Stamps are compared as strings.

The **writer id** is 8 random bytes. An implementation MUST create a new one each time it opens the local database. A copied or restored database, or a second browser tab, then never produces the same stamp twice.

A device keeps the highest time and counter it has seen, in its own stamps and in those it reads. To create a stamp, it takes the current time if it is greater than that time, with a counter of 0. Otherwise it takes the highest time seen and increments the counter. If the counter would exceed `ffff`, it adds one millisecond and restarts at 0.

An edit made after seeing another one is therefore always greater, even on a device whose clock is late.

## 5. Merge

Merging two states of the same document gives:

1. `created`: the greater of the two.
2. `deleted`: the greater of the two, or the only one present, or absent.
3. `fields`: every field of both. When both have it, the entry with the greater stamp.
4. Then every field entry whose stamp is lower than `deleted` is dropped.

If two entries have the same stamp and differ, which only a bug can cause, serialize both with [JCS](https://www.rfc-editor.org/rfc/rfc8785) and keep the greater, compared as bytes.

The result does not depend on the order in which states are merged, nor on how many times. Any two devices that saw the same edits hold the same state.

A consequence worth knowing: an edit made offline does not bring back a document that another device deleted meanwhile. Only a new `set` does.

## 6. Local edits

Each operation creates one stamp `s` and uses it for everything it writes.

- **Set a document that does not exist**: `created` becomes `s`, each given field becomes `[s, value]`, and any other entry that has a value becomes `[s]`.
- **Set a document that exists**: fields whose value is different, or new, become `[s, value]`. Fields missing from the new content become `[s]`. Unchanged fields keep their entry: this is what lets an app save whole objects and still merge field by field.
- **Update**: the same, for the given fields only. The document MUST exist.
- **Delete**: `deleted` becomes `s` and all fields are dropped. The state is kept, because a device that was offline would otherwise bring the document back.

Values are compared as JSON values, regardless of the order of object keys. An operation that changes nothing creates no stamp and no event.

The edit is written to the local database before the operation returns. An edit that would exceed the size limit is refused.

### 6.1 Local database

The local database holds the data keys and, for each document, the state, the current event (section 7) and which provider is known to hold that event. For files, it holds the blobs that are on the device, and what section 9 needs to remember. For each space (section 10), it holds the space event, the content keys received, the current event of each seat for each document, and the files. How they are stored is up to the implementation.

It also holds a random **account id**, which stays the same when the data key changes, and is replaced when the user signs out or erases everything.

Several programs can share one local database, such as the tabs of a browser. Each one behaves as a device: it has its own writer id and its own connections. Two rules keep them from undoing each other's work:

- To store a document, a program reads the stored one, merges it with its own and writes the result in a single transaction. Otherwise it would erase an edit that another program made since its last read, and that was already reported as safe.
- In the same transaction, it checks the account id and the data keys. If the account id is gone or is another one, the user signed out: it MUST NOT write anything, or data would come back on a device that was cleared, or end up in the account of someone else. A browser can freeze a tab for hours, which then missed both the sign-out and the start of the next account. If only the data keys are different, it adopts them (section 2.2) before it writes.

Edits stored by a program that stopped before sending them are sent by the next one that opens the database. A program that is stopping MUST NOT report an edit as safe if it did not store it.

What is stored for a space is deleted when the user leaves it, that is when their `space:` document (section 10.5) is deleted. If this document is only unknown, the device MUST keep the rest: another program may have just joined the space.

## 7. Publishing

For each document, a device keeps its state and the **current event**: among the events it has seen or signed for this address, the one that NIP-01 retains (highest `created_at`, then lowest id).

The rule that drives everything:

> The current event of a document carries its merged state. When it does not, the device signs a new one.

- `created_at` is the current time in seconds, or the `created_at` of the current event plus one, whichever is greater. A lower value would make providers discard the new event.
- The event is signed when it is about to be sent, not when the edit is made. Several quick edits SHOULD be grouped into one event.
- When the difference comes from a received event and not from a local edit, the device SHOULD wait a random time of up to 10 seconds and check again, so that several devices do not repair the same document at once.
- A device SHOULD NOT sign more than 50 events with the same `created_at`, because relays cannot page through more events in one second than their page size (section 8.1). When it has more to sign, it gives the others the seconds just before, as long as they are later than the `created_at` of the event to replace, then the seconds after.

A clock that was ahead leaves events with a date that providers refuse. When the current event was signed by this device, was accepted by no provider, and is dated more than 900 seconds after both the clock and the newest event of this document that a provider is known to hold, the device forgets it and signs another one. The new date MUST be greater than that of the event the provider holds, even if the clock is late: some relays answer that they accepted an older event, and drop it.

Some relays also refuse events older than a few years, so a document that never changes could not be given to a new provider. When a provider refuses as `invalid` a current event that is more than 30 days old, the device signs the same state again with the current time, and sends the new event to every provider. If it is refused too, section 8.2 applies.

A provider can also refuse a current event because a kind `5` of the same key deleted it. This is not a request to erase everything: a device that used this key before asked for it (section 13), or left this provider (section 12). When the device finds this kind `5` on the provider, it signs the same state again, with a later date.

If a merge produces a state above the size limit, the device keeps it, does not publish it, and reports it to the app until an edit makes it smaller.

## 8. Sync

A device syncs with each provider separately, each time it connects:

1. **Subscribe** to new events, with one request for the documents, `{"kinds": [30078], "authors": ["<data public key>"], "limit": 1}`, and another one for the kind `62`. The limit is not `0`, because some relays never send `EOSE` for it. The stored event that comes with each request is merged like any other.
2. **Compare and read.** With a provider that supports [NIP-77](https://github.com/nostr-protocol/nips/blob/master/77.md), reconcile the ids of the current events on the filter `{"kinds": [30078], "authors": ["<data public key>"]}` and fetch the missing ones. Otherwise read the whole set (section 8.1). Then read the kind `62`. Merge each event received.
3. **Write.** For each document, apply the rule of section 7, then send the current event if the provider does not hold it, whichever device signed it. Edits made on this device go first. The rest waits for the random time of section 7.

Events received on the subscription are merged the same way.

A device MUST complete step 2 before it sends a document to that provider. A provider keeps one event per document, so writing first would erase an edit that this device has not seen, and that may exist nowhere else.

A read is complete only when the provider says so, with `EOSE` or at the end of the NIP-77 exchange. A device MUST NOT replace this answer by a delay, as many Nostr libraries do: when it does not come, the device closes the connection and starts again later. If the subscription of step 1 ends on its own, events may be missed, so the device does the same.

A provider that lost data is not a special case: it lacks the current events, so it receives them again.

Providers may require authentication ([NIP-42](https://github.com/nostr-protocol/nips/blob/master/42.md)). The device answers with the data key. Some providers answer strangers as if they held nothing, so a device that receives a challenge during steps 1 and 2 MUST authenticate, then do both again.

Three rules follow from relays that only show the documents to their author:

- A request for documents MUST NOT ask for other kinds. Some relays refuse a request for kinds that are all protected, but answer one that mixes them with others without a word about what they hide.
- A connection serves one data key, because some relays refuse to authenticate a second one. A device that has several (section 11) opens a connection for each, and only sends events through that of the key it writes with.
- When a NIP-77 exchange says that the provider holds none of the events compared, the device MUST read the whole set to be sure: some relays hide protected events from comparisons even after an authentication.

### 8.1 Reading without NIP-77

Ask for pages with `limit`, then use the lowest `created_at` received as the next `until`. This bound is inclusive, so events come twice and are ignored the second time.

A page that brings nothing new is not always the last one: it can be full of events that share one date. If it is empty, or smaller than the largest page received, the read is complete. Otherwise the provider may hold more events of that second than it shows, and says nothing about it. The device then asks once more, with an `until` one second before. The read is complete if the answer is empty, if the page held fewer than 100 events, and if every event received so far was in that page. In any other case this provider cannot be read completely with pages, and the device MUST NOT write to it. The same goes for a provider that sends events later than `until`.

This works with providers that send at least 100 events per page, which is why section 7 limits the events of one second to fewer. With a smaller page, a device cannot always notice that events are missing.

A device MUST NOT use `since` with the date of its last sync: an event can reach a provider long after it was signed, and would never be read.

### 8.2 Refusals

| Answer to an event | Device |
|---|---|
| Accepted, or `duplicate` | Done |
| `rate-limited` | Waits, longer each time, then sends again, one event at a time |
| `auth-required` | Authenticates, then sends again |
| Anything else | Reads this address from the provider. If it holds a newer event, merges it and continues from section 7. Otherwise reports the refusal and does not insist until the next connection |

A refusal by one provider MUST NOT block the others.

Some providers close the connection instead of refusing an event. After such a loss, the device sends the events that were on their way last, and one by one, so that a single one does not hold back the rest.

## 9. Files

### 9.1 In a document

A file is a value, alone or anywhere inside a field:

```json
{
  "$file": {
    "sha256": "<hash of the encrypted bytes, hex>",
    "key": "<32 bytes, hex>",
    "nonce": "<12 bytes, hex>",
    "size": 11,
    "type": "text/plain",
    "name": "hello.txt"
  }
}
```

`size`, `type` and `name` describe the original file, and `name` is optional. Merging treats a file like any other value. An object whose only member is `$file` MUST NOT be used for anything else.

A file without `key` and `nonce` is a **public file** (section 9.6). A file that has only one of the two is invalid: a reader MUST report it as unavailable, and MUST NOT treat it as public.

A file belongs to the user's own data or to the space where it was added. To use it elsewhere, an app adds it again.

### 9.2 Encryption

Unless the app asks for a public file, the file is encrypted with AES-256-GCM, with a random key and nonce made for this file alone. The 16-byte tag follows the encrypted bytes. The result is the **blob**, and its SHA-256 is its name on the servers.

A reader MUST check the hash of the blob and the tag before it gives anything to the app.

An implementation MAY read the whole file in memory, and SHOULD refuse files above 100 MB.

### 9.3 Upload

1. The device encrypts the file, stores the blob locally, and returns the value to the app. No network is needed.
2. Nothing is uploaded until a document of the device uses the file.
3. The device then makes sure that **each file server of the list holds the blob**. It asks with a `HEAD` request ([BUD-01](https://github.com/hzrd149/blossom/blob/master/buds/01.md)), and uploads the blob if the server does not have it ([BUD-02](https://github.com/hzrd149/blossom/blob/master/buds/02.md)), with the type `application/octet-stream`. Some servers answer with an error of their own instead of `404`: anything but a success, a limit on requests or the lack of an answer means that the blob is not there.
4. It keeps the local blob at least until one server of the list holds it. After that, the blob is a cache entry that can be evicted.

Step 3 concerns every file that a document of the device uses, whichever device added it. If the blob is not on the device, it downloads it from another server first. This is how a server that joins the list, or that lost everything, gets the files, even if the device that added them is gone.

The device checks each file again on each server every 3 days. This also keeps the files alive: the reference server, as it is configured by default, deletes what nobody asked for during a week.

A failure leads to a new attempt later, after 5 seconds, then twice as long each time, up to 5 minutes, or when the server says (`Retry-After`). A refused upload (`4xx`, except `408` and `429`) is remembered for 3 days. A device SHOULD NOT download files only to offer them to a server that just refused several others of the same type, whatever their size: many servers only take images.

Authorizations ([BUD-11](https://github.com/hzrd149/blossom/blob/master/buds/11.md)) are signed by the data key and MUST carry the `x` and `server` tags. Without them, a server could reuse a deletion on another one. Three details make them work in practice:

- `created_at` is one minute in the past and `expiration` one hour in the future, for devices whose clock is wrong. It cannot be much older: some servers refuse a date that is 3 minutes away from theirs.
- BUD-11 asks for base64url without padding, and some servers only read standard base64. If the length of the JSON is a multiple of 3, both give the same text: the device pads the `content` of the event for that.
- A download carries one only if the server answered `401` without it.

Servers remember who uploaded a blob, and usually let nobody else delete it. Some then answer with an error of their own (`5xx`) instead of `403`: a device that has several keys MUST try them all before it takes this for a failure. When the data key changes (section 2.2), the device uploads again the blobs that the former key uploaded, then deletes them with the former key. Some servers delete a blob for everybody at the request of one owner: the device MUST check that it is still there, and upload it once more if it is not.

The document is not held back while its file uploads. Another device can therefore receive a file that no server has yet: if the document started to use it less than an hour ago, that device tries again for a minute before it reports the file as unavailable.

### 9.4 Download

A device downloads a file when the app asks for it, or to give it to another server (section 9.3). It asks the servers known to hold it, then the others of the list, then the default and former ones. It MUST stop reading when a server sends more than the size that the document gives, plus the tag.

### 9.5 Deletion

A blob is **unused** when no document that exists contains its hash in a field. Each device records the date when it sees that a blob is unused, starting with the one that adds a file that no document uses yet. When a blob has stayed unused for 30 days, the device deletes it from the servers of the list ([BUD-12](https://github.com/hzrd149/blossom/blob/master/buds/12.md)), with its data key and each former one, then forgets it.

Another device can use the file in a document that this one did not receive yet. A device therefore MUST NOT delete anything unless it is up to date: it read everything from a relay of the list, and tried the others.

The delay protects a file that a device puts back while offline. If it comes back later than that, and does not have the blob anymore, the file is lost.

### 9.6 Public files

A public file is not encrypted: the blob is the original file, `sha256` is its hash, and `key` and `nonce` are absent. An implementation MUST NOT create one unless the app asked for it explicitly. Sections 9.3 to 9.5 apply, with three differences:

- The upload uses the type of the file instead of `application/octet-stream`.
- Authorizations are signed by the **public file key**, never by the data key or the seat key.
- The hash is that of a content anyone may have, so two users can upload the same blob. The device that adds a public file uploads it even if the server has it, to be one of its owners. Blossom does not say whether a deletion by one owner removes the blob for the others. If it does, the check of section 9.3 puts it back.

```text
public_file_key = HKDF-SHA256(ikm = secret key (32 bytes), salt = "unbackend/v1", info = "public files", length = 32)
```

The secret key is the data key, or the seat key in a space. The result is used as a secp256k1 secret key. All the devices that can write the document can then delete the file, and a server cannot tell from the keys that a public file and private data belong to the same person.

The address of a public file is `<https:// provider>/<sha256>`, to which a file extension can be added ([BUD-01](https://github.com/hzrd149/blossom/blob/master/buds/01.md)). An implementation MUST NOT give an address for an encrypted file.

## 10. Spaces

### 10.1 Keys

| Key | Held by | Use |
|---|---|---|
| Owner key | The devices of the owner | Signs the list of seats. Its public key identifies the space |
| Seat key | One member, and the owner | Signs the documents this member writes |
| Content key | All members | Encrypts documents. It is replaced each time someone is removed |
| Space address key | All members | Computes addresses, as in section 2.3 |

All are random. Owner and seat keys are secp256k1 key pairs, the two others are 32 bytes. They MUST NOT be derived from an identity or a data key, nor used in two spaces.

The owner also has a seat, writes documents with it, and has the rights of an editor. In this section, "the editors" include the owner.

### 10.2 The space event

The owner key signs one event that says who belongs to the space:

```json
{
  "kind": 30079,
  "pubkey": "<owner public key>",
  "tags": [["d", ""]],
  "content": "{\"v\":1,\"seats\":{...},\"info\":\"...\"}"
}
```

- `seats` has one member per seat: its public key, and the current content key in hex, encrypted with NIP-44 from the owner key to the seat key.
- `info` is encrypted with the current content key, and contains:

```json
{
  "name": "Family",
  "members": { "<seat public key>": { "role": "editor", "name": "Alice" } },
  "keys": ["<older content key>", "<current content key>"],
  "address_key": "<hex>",
  "providers": ["wss://one.example.com", "https://files.example.com"]
}
```

`role` is `editor` or `viewer`, or `owner` for the seat of the owner. A list with two owners is invalid. `keys` ends with the current content key, preceded by the 49 before it at most. A space has at most 100 seats, and names are at most 64 bytes long: this keeps the event under 65,536 bytes.

To encrypt with a content key, use NIP-44 with this key in place of the conversation key.

Kind `30079` is provisional. Kind `30078` does not fit, because NIP-78 asks relays to serve it to its author only.

### 10.3 Documents

A document of a space has the state of section 4 and the event of section 3, except that:

- the kind is `30079`,
- it is signed by the seat key of the member who writes,
- `content` is encrypted with the current content key,
- the address is computed with the space address key.

**Each editor has their own event for a document**, so a provider never replaces the edit of one member by the edit of another.

> The state of a document is the merge of the current events of all the seats that are editors now.

A reader MUST ignore events from any other key. It keeps every content key it has received, and tries them from the newest to the oldest. It keeps an event that it cannot decrypt yet, and tries again when the space event changes.

The latest space event counts, even for a device that is not in it: once a provider showed that a seat was removed, its devices do not go back to an older event that another provider still has. They can only use that one to read what they could already read.

A reader MUST also ignore an event of another seat that contains a stamp more than 24 hours ahead of its own clock. Otherwise one member could take the highest stamps and block a document forever.

A device whose clock was ahead has such stamps in its own states. Before it publishes, it replaces them by new ones, in the same order and greater than all the others it knows, and it forgets the events it signed meanwhile that no provider accepted. The events it then signs are dated after those of this seat that a provider holds (section 7).

A device cannot tell a clock that was ahead from one that has just become late, and giving new stamps in the second case would send its edits back in time. For this rule, the current time is therefore the greatest of its clock and the `created_at` of the events that providers returned or accepted, since common relays refuse events from the future.

### 10.4 Writing

Section 7 becomes:

- When its local state contains something that the merge of the editors' current events lacks, an editor's device signs an event for its seat, with its whole local state. When nothing is missing, it signs nothing: receiving an edit does not make every member publish it again.
- In this comparison, an event encrypted with a content key that the space event no longer lists counts as missing. Documents then move to recent keys little by little, and a new member can read all of them.
- When a document is deleted and the event of its own seat still contains fields older than the deletion, the device replaces that event. The content would otherwise stay on the providers.
- An editor's device merges every valid event of an editor that it reads, even if it knows a newer one from the same seat. Two devices of a seat replace each other's events, and the older one can hold an edit that exists nowhere else.
- A viewer's device never signs a document. Its state is recomputed from the editors' events, and is never merged with older local states.
- A device that stops being an editor sets aside the states it holds, and merges them back if it becomes one again. A space event can be incomplete for a moment, when a device of the owner has not seen a new member yet, and edits that were not sent would be lost.

An editor cannot sign the event of another seat again when a provider refuses it for its age (section 7). It signs one for its own seat instead.

When a device of the owner knows about a removal, it signs no document until the space event that follows from it is ready (section 10.7). The edits are safe on the device meanwhile. Otherwise the removed member could read them, since they still have the current content key.

In step 3 of section 8, a device sends what the provider lacks, in this order:

1. If a member is being removed, the documents handed over (section 10.7).
2. The space event. A provider that holds a document then also holds the key to read it, and a provider that lost its data can receive new members again while the owner is away. A device of the owner does not send one that differs from what its own documents say (section 10.5).
3. If it is not a device of the owner, its arrival (section 10.6).
4. If it is an editor, the events of its own seat.
5. If it is an editor, the current events of the other editors, because the device that signed them may be gone. A viewer does not, since it cannot save what these events would replace. A provider may refuse events signed by another key: this is not an error.

Section 8 applies to each space, with the kind `30079` and the seats that are editors as authors. This also gives the arrivals of the editors. Those of the viewers take one more filter, `{"kinds": [30079], "authors": [...], "#d": [""]}`: a device of the owner asks for all of them, a device of a viewer for that of its own seat. The device also follows the space event and the kind `62` of the owner key. It authenticates with its seat key, and subscribes again when the editors change.

Files are uploaded with the seat key, and public files with the public file key made from it. The devices of the owner, which have all seat keys, those of removed members included, can delete any file of the space.

### 10.5 What each member stores

Everything a user knows about their spaces is in their own data, so that it reaches all their devices. These documents are in the collection `$unbackend`.

Every member has one document per space, with the id `space:<owner public key>`:

| Field | Value |
|---|---|
| `seat` | The secret key of the seat, hex |
| `providers` | The providers of the space |

For a public space (section 10.8), it also has the field `public`, which is `true`. A member's device updates `providers` each time a new space event changes them, so that the other devices of this member start at the right place.

Leaving a space means deleting this document.

The owner has more fields in it:

| Field | Value |
|---|---|
| `owner` | The secret owner key, hex |
| `name`, `address_key` | As in the space event. A public space has no `address_key` |
| `used:<url>` | `true`, for each provider that the space ever had (section 12) |

The owner also has one document per seat, one per content key, and one per seat that was removed:

| Id | Fields |
|---|---|
| `member:<owner public key>:<seat public key>` | `role`, `name`, `secret`, the secret key of the seat in hex, and `joined`, which is `true` once someone uses the seat (section 10.6) |
| `key:<owner public key>:<16 random hex characters>` | `key`, the content key in hex, and `removed`, explained in section 10.7 |
| `former:<owner public key>:<seat public key>` | `secret`, as above, and `clean`, the list of the relays that deleted what this seat had sent (section 10.7) |

These documents merge like any others, so the owner can manage members from several devices, even offline.

The space event is computed from them. When the content of the current space event differs, whatever the order of its members, the owner's device publishes a new one, with the `created_at` of section 7. The device where the change was made does so at once. The others SHOULD wait a random time of 2 to 10 seconds and check again, so that they do not all publish it.

- It sends the `key:` documents to a provider only after the `member:` documents. If a key arrived before the removal it was made for, another device of the owner could give it to the removed member.
- It sends the space event only after all the documents it comes from.
- It MUST NOT replace, nor send again, a space event when a provider holds one that lists a content key it does not have, even an older one: its own documents are then out of date, and it could bring back someone who was removed. It reads the providers of its own data first, and the document of the key comes with the others. This is why it also reads the relays of the space that it can reach before it publishes.
- If it has read **every** provider of its own data and the key is still missing, the documents behind this event are lost. It then removes the seats that this event leaves out and that were created before its `created_at`, because they may have been removed: in doubt, they stay out. It adds a new content key and publishes.

### 10.6 Inviting

The owner creates a seat, adds it to the space, and gives its secret key to the new member. The invite is this JSON, encoded in base64url without padding:

```json
{ "v": 1, "owner": "<owner public key>", "seat": "<secret key of the seat, hex>", "providers": ["wss://one.example.com"] }
```

To join, a device reads the space event from these providers, checks its signature, decrypts it with the seat key, and stores the document of section 10.5. The owner can be offline.

An invite works once a provider holds a space event that includes its seat. When there is none yet, or when the seat is not in it, the device SHOULD try again for a few seconds before it gives up.

Apps SHOULD put the invite in the fragment of a link, after `#`, because browsers do not send it to the server.

Several people can use the same seat. They then have the same rights and can only be removed together.

**Arrival.** To tell the owner that an invite was used, a device that joined signs this event with the key of its seat:

```json
{
  "kind": 30079,
  "pubkey": "<seat public key>",
  "tags": [["d", ""]],
  "content": ""
}
```

A device that finds one on a provider keeps it and signs no other, so a seat has one arrival, whatever the number of devices and people. It sends it to the providers of the space like any event it holds, but a refusal is not an error, and nothing waits for it.

When a device of the owner reads the arrival of a seat that its documents have, it writes `joined` in the `member:` document, which tells the other devices of the owner. An arrival says that someone has the invite, not who. It is deleted with everything else that the seat sent (sections 10.7 and 13).

### 10.7 Removing

To remove a member, a device of the owner reads the providers, deletes the document of the seat, and adds a new content key. To turn an editor into a viewer, it only changes the role.

A seat that was removed MUST NOT be added again: a person who comes back gets a new one. A role changed at the same time on another device does not bring the seat back, because an edit never revives a deleted document (section 5).

The content keys are ordered by the `created` stamp of their document, and the newest is the current one. Its `removed` field says which removals its creator knew about:

```text
removed = hex(SHA-256(public keys of all removed seats, in lowercase hex, sorted and concatenated))
```

> A device of the owner publishes a space event only if the `removed` field of the current content key matches the seats it knows to be removed. When it does not, the device adds a new content key first.

Without this rule, two devices of the owner could work against each other: one removes Bob while the other, which does not know yet, creates a key and gives it to Bob.

After a removal:

- the edits of the removed member that no editor had received are lost,
- documents are encrypted with the new key when they are next edited, not all at once, since the removed member could already read them.

**Handing over.** Before it publishes the new space event, the device of the owner SHOULD publish, with its own seat, the documents that this member contributed to: readers would otherwise miss this content until an editor does it. These events are encrypted with the current key, which the removed member has. They MUST only contain what was published with the content keys that the current space event lists: neither the edits that wait for the next key, nor those already encrypted with a key that this member never had. The second case happens when another device of the owner, which was out of date, brought the member back for a moment.

**Cleaning.** Only the key of the removed seat can delete what it sent. The device that removes a seat writes the `former:` document (section 10.5) before it deletes the `member:` one, so that any device of the owner can do it. For each relay of the space that is not in `clean`, such a device deletes the events of this seat as in section 13, without a kind `62`, then adds the relay to `clean`. It does so only when all this is true:

- the seat is no longer in the documents of the owner,
- the relay was seen to hold the current space event, and nothing is waiting to be sent,
- the space event changed more than 30 seconds ago. A device of the removed member that does not know yet would send again what was deleted.

If a provider then shows a space event that includes this seat again, because another device of the owner was out of date, `clean` starts again from an empty list.

The number of removals is not limited. Each one leaves three small documents in the owner's data.

### 10.8 Public spaces

A public space can be read by anyone, without a seat. The owner chooses this when creating the space, and it never changes. A device keeps the choice in the field `public` of its `space:` document, and MUST ignore a space event that contradicts it: a mistake would otherwise publish the content of a private space.

Sections 10.1 to 10.7 apply, with the differences below.

**The space event** is not encrypted. Its content is:

```json
{
  "v": 1,
  "public": true,
  "name": "My blog",
  "members": { "<seat public key>": { "role": "owner" }, "<seat public key>": { "role": "editor" } },
  "keys": ["<current content key>"],
  "providers": ["wss://one.example.com", "https://files.example.com"]
}
```

There is no address key, and `keys` only has the current content key. It encrypts nothing and everyone can read it: it tells the devices of the owner whether their documents are up to date (section 10.5). The owner has the same `key:` documents as for a private space, with the same rule about `removed`, but does not have to wait for the next key before signing a document.

Every seat other than that of the owner is an editor. The names of the members stay in the owner's documents.

**A document** is not encrypted either:

```json
{
  "kind": 30079,
  "pubkey": "<seat public key>",
  "tags": [["d", "posts/hello"], ["c", "posts"]],
  "content": "<state, serialized>"
}
```

- The `d` tag is the collection, `/`, and the id. A collection cannot contain `/`, so the first one separates them.
- The `c` tag is the collection, so that it can be queried alone.
- A reader MUST ignore an event whose tags do not match the collection and id of its state.
- In addition to the limit of section 3, the whole `EVENT` message MUST NOT exceed 65,536 bytes. Without encryption, quotes and line breaks are escaped twice: 40,960 bytes of state can become 82,000.

**Files** MUST be public files. The key of an encrypted one would be readable in the document.

**The address** of the space is encoded in Bech32m, like the recovery code (section 2.1), with the prefix `unbackendspace` and without the limit of 90 characters. It contains:

| Bytes | Content |
|---|---|
| 1 | Version of this format, `1` |
| 2 to 33 | Owner public key |
| 34 and later | URLs of the relays, at least one, in UTF-8 and separated by a space |

**A visitor** has no seat and reads as follows:

1. Get the space event from the relays of the address, then from the providers it lists, and keep the current one. A visitor that kept a copy still asks the relays of the address: the copy can name providers that are gone.
2. Ask each provider for what the app needs, with the editors as authors: `{"kinds": [30079], "authors": [...], "#d": ["posts/hello"]}` for a document, or `"#c": ["posts"]` for a collection, page by page as in section 8.1.
3. Merge the states of each document.

A visitor SHOULD ask every provider and merge the answers, since one of them can lack the latest edit. It MAY stop waiting for the others a few seconds after a provider of the current space event has answered. The answer of a former provider is not enough, nor is one given before the authentication that the provider asked for (section 8). A visitor publishes nothing. If a provider requires authentication, it uses a random key made for this purpose, never its data key or an identity.

## 11. Connecting a Nostr identity

A user can keep their data keys under a Nostr identity instead of a recovery code. The identity publishes a **key event**:

```json
{
  "kind": 30078,
  "pubkey": "<identity public key>",
  "tags": [["d", "unbackend:<app>"]],
  "content": "<key list, encrypted with NIP-44 from the identity to itself>"
}
```

```json
{ "v": 1, "keys": [[1798459200, "<secret key, hex>"]] }
```

Each entry is the time the data key was created, in seconds, and the secret key. The time `0` means that the data of this key was erased (section 13).

- Two key lists merge into the union of their keys. If a key has two times, the lowest is kept, so an erased key stays erased.
- The device writes under the oldest key, or the lowest hex value if two have the same time. It reads the documents of all of them. It MUST NOT use a key whose time is `0`, neither to read nor to write.
- Keys are never removed from the list. This is what makes it safe for two devices to connect the same identity before seeing each other.

To connect, a device:

1. Reads the key event from every default provider and every current one that it can reach, and merges the lists.
2. Asks these providers for a kind `62` signed by each key that it did not have. A provider that missed a request to erase still gives the key and its documents. If any provider has the request, the time of the key becomes `0`.
3. Adds its own key, only if the merged list has no key that can be used.
4. Publishes the merged list, if it differs from the one it read.
5. Waits until a default provider holds the key event. New devices start there, so the identity is not connected before that.

If its own key is not in the list, it then moves its data (section 2.2).

- It MUST NOT publish a key event before at least one provider answered.
- It MUST NOT send a key event to a provider without having read the one that provider holds.
- It MUST NOT replace a key event that it cannot decrypt.

Key events are published to the default providers and to the current ones. A connected device keeps the last one, and sends it again to a provider that lost it or joined later: this does not need the signer. It also reads the deletions of the key event (section 13). It MUST NOT send a key event that is not dated after them, and gives a new one a later date.

Changing the list needs the signer, which is not always there, and can refuse. A device MUST NOT ask it again on its own for a list that it refused. A device that has no signer at hand, or whose signer refused, keeps what it learned and tells the app to connect again in these cases:

- it received a key event that it did not decrypt yet,
- its list is not the published one, for instance because a key was erased,
- it has not seen a default provider hold the key event for 14 days. Two devices that connected while the providers had lost the key event have different keys, and nothing else would tell them.

## 12. Providers

The user can replace the default providers of their own data. A space has its own, chosen by the owner (section 10). The choice is a document like any other, so that it reaches all devices and merges when two of them change it:

- collection `$unbackend`, id `providers`,
- one field per provider, whose name is the normalized URL and whose value is `true`.

URLs are normalized as follows: lowercase scheme and host, no default port, no trailing slash.

When this document has at least one `wss://` field, its relays replace the default ones, and the same goes for `https://` fields and file servers. Without any, the default ones are used.

What a device exchanges with a relay depends on its place:

| Relay | Reads | Sends |
|---|---|---|
| In the list | everything | everything |
| Default one, not in the list | this document and the kind `62` | this document |
| Former one, not left yet | everything, one last time | this document |

- A default provider goes on receiving this document and the key event, so that a new device, which only knows the default ones, finds the others.
- A former provider can hold edits that no other device has read, and devices that were offline still start there. Each device reads it completely once and sends it the new list, then leaves it. If it cannot be reached, the device tries for 30 days.
- The same goes for a default provider that a new version of the app replaced by another.
- A device sends all the current events to a provider that joins the list.

An edit is safe once a provider **of the list** holds its event: a copy on a former provider does not count, since nobody will read it there. This document itself is safe once a default provider holds it.

File servers need less: each device brings the files to the ones of the list (section 9.3), and can still read from the default and former ones.

A provider that leaves the list keeps what it has, unless it is asked to erase it. The device then sends it deletion requests (kind `5`), as in section 13, and MUST NOT send a kind `62`: the other devices would take it for a request to erase everything, and clear their own data.

**The providers of a space** are in its space event, and only the owner changes them. Every member then does what the table says for a relay of the list and for a former one. Two things differ for the owner:

- The devices of the owner write a field `used:<url>` in the `space:` document (section 10.5) for each provider they choose. Fields of different providers merge, so none is forgotten when two devices change the providers at the same time, and erasing the space can ask them all.
- An invite that was already sent, or the address of a public space, leads to former providers. For 30 days after the last change, the devices of the owner go on sending the space event there.

## 13. Erasing

To erase everything, a device first clears its local data and never uses its data keys again. It only keeps what it needs to finish: the secret keys, the providers to ask, the hashes of the files, the time of the decision and, if an identity is connected, the signed deletion of the key event. It MUST do both in one transaction.

Then, on each default, current and former provider, and for each data key that can be used:

1. It sends a request to vanish (kind `62`, [NIP-62](https://github.com/nostr-protocol/nips/blob/master/62.md)) signed by the data key and naming that provider. Its `created_at` is the time of the decision, even if it is sent days later.
2. It reads all the documents of the key. It MUST NOT rely on the answer to the request: common relays accept a kind `62`, keep it and delete nothing.
3. If documents are left, it sends deletion requests (kind `5`, [NIP-09](https://github.com/nostr-protocol/nips/blob/master/09.md)) with the `e` and `a` tags of each, dated at or after the newest of them.
4. It reads again. The provider is done when nothing is left.

The device also deletes the documents that it sent with former keys (section 2.2), with steps 2 to 4 only. It MUST NOT send a kind `62` signed by a former key: another device may still use this key, and would lose its data. Such a device sends its documents again.

If an identity is connected, it signs a kind `5` with the `a` tag of the key event, and the `e` tag of each key event that the device saw: some providers only delete by id, accept the rest without a word, and may hold an older one. It is sent to the same providers. The device needs the signer for this, or the agreement of the user to leave the key event behind. The device then reads the key event again, and the provider is not done while it shows one that is not dated later than the kind `5`. Some providers only show it to the identity: the device then has to trust their answer.

A provider that cannot be reached, or that keeps the documents, is asked again later, for 30 days, even if the user signs out of a new account on the same device in the meantime.

It also deletes the files from each default, current and former file server: all those it knows of, used or not, public ones included, with every data key and every former one (section 2.2). For an encrypted file, it then checks with a `HEAD` request that the blob is gone. A public file can stay if someone else uploaded it too. A file that this device never heard of also stays, for instance one that another device added and removed within minutes.

A device that receives a kind `62` signed by one of its data keys compares its `created_at` with the time when it adopted its keys (section 2.2):

- If the request is not older, it is about the data of this device. The device MUST clear its local data and stop syncing.
- If the request is older, the key was already erased when the device got it, from a provider that missed the request or from an old recovery code. The device MUST stop using the key: it gives it the time `0` (section 11), and keeps its own data under another key, a new one if it has none left.

This is best effort. If every provider forgot the request, a device that comes back later does not know about it and publishes its data again. And if a device can only reach a provider that missed the request, it takes the erased data for current.

To erase a space, the owner does the same with the owner key and every seat key, those of removed members included, on every provider that the space ever had (section 12). The device then deletes its `space:`, `member:`, `former:` and `key:` documents, in the transaction that stores what is left to erase. Erasing everything also erases the spaces that the user owns, since nobody could manage them, and leaves those of the others. A member that receives a kind `62` signed by the owner key stops syncing the space and tells the app that it is closed. The local copy stays until the member leaves, so that one person cannot destroy what the others have.

## 14. Versions

An event whose `v` is greater than what an implementation supports MUST NOT be replaced. The implementation keeps local edits to this document, does not publish them, and tells the app that an update is needed.

The same goes for a space event, a key event, an invite and the address of a public space.

Any change to the members of a state, to the merge rules, to addresses, to files or to spaces requires a new version.

## 15. Security and privacy

- **A provider cannot read or forge data.** It sees the data public key, the number of documents, their padded size, when they change, and the IP address of the devices. A file server sees the exact size of the files.
- **A public file is public for good.** Anyone who has its address or its hash can read it, and copies outlive its deletion. Its metadata, such as the place where a photo was taken, is published with it. The server can link the public files of one user in one app to each other, and to other traffic from the same IP address.
- **A provider knows who shares a space with whom**, but only as random keys: a member reads the events of all the editors. It also sees when each invite is first used. If a device uses the same provider for its own data, that provider can link its data key to its seat.
- **A provider can withhold data or serve an old version.** An old version is harmless once merged. Withholding is only visible by comparing providers, which is one reason to use several.
- **A key event reveals that an identity uses an app**, to anyone the provider serves it to. A provider that receives it can also link the identity to the data key, since both come from the same device. Users who want to avoid this keep the recovery code.
- **Anything the user allows to decrypt with their identity can read the key event**, hence the data of the app.
- **Erasing depends on the providers.** Each one can keep a copy, or miss the request (section 13). What it keeps stays encrypted.
- **Whoever has the data key has everything**, past and future, including the seats and the spaces the user owns. There is no forward secrecy, and version 1 has no rotation of the data key.
- **An invite gives access** to whoever reads it, until the owner removes the seat. The owner sees that it was used, not by whom.
- **A public space is public for good.** Besides the content, it shows the time of each edit to the millisecond, which edits come from the same session of the same device (the writer id), and the ids of deleted documents. An app MUST treat what it reads there as untrusted, above all before showing it as HTML.
- **Editors trust each other.** An editor can change or delete every document, and can attribute an edit to someone else, since each event carries the merged state. An app that needs proof of who wrote what cannot rely on this format.
- **The owner can act as any member**, because they created the seats.
- **Removal is not retroactive.** A removed member keeps what they read, and can still decrypt the documents that nobody edited since.
- **A lost owner key freezes the space**: members go on reading and writing, but nobody can invite or remove.
- **An edit can still be lost** in one case, outside of removals: two devices with the same key send the same document to a provider within the same moment, and the one whose event was replaced is destroyed before it reconnects.

## 16. Open questions

1. **Stolen device.** Spaces can replace their keys, a data key cannot. What should happen?
2. **Growth.** Deleted documents, removed fields and removed members leave a small trace forever. Is there a safe moment to drop it?
3. **Partial sync.** Every device holds every document. Does an app need to load one collection only, at the cost of telling providers which documents belong together?
4. **Event kind.** `30079` is unused today, and has to be registered. Will public relays keep it as they keep `30078`?
5. **Several owners.** Sharing the owner key is possible but cannot be undone. Is there a better way?
6. **Open writing.** Strangers could each write in a public space of their own, and apps could gather the documents that answer each other. How would an app find them, and handle spam?
7. **Review.** Spaces combine standard encryption in a new way. They need an outside review before anyone relies on them.

## Appendix: test vectors

### Keys and addresses

| Name | Value |
|---|---|
| Secret key | `b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef` |
| Recovery code | `unbackendkey1kls4zc52a54x40m3tzqfea8nca3ww9s08z6d5448snvsg5vselhs60cdjg` |
| Public key | `dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659` |
| Address key | `854af114f95a416948191e4c9205241619955d3d1d79d5a5f15c1309ae385e0a` |
| Address of `notes`, `k3f9` | `2f502b9b8658e77b2c8d6d0bd3ee6368126036d8b940b9e0bd4bad98ba536d15` |
| Address of `notes`, `épicerie` | `27b1e7d7f14aa9601b17af4a2b11a4e84db83e9f33a933dde72016719bfea7e3` |
| Address of `$unbackend`, `providers` | `cd3cfa4da67fd6dcecb495d1068fae20dc526510329666bc1b7f5f2bf8146c6e` |

### Stamps

Device A has the writer id `a1a1a1a1a1a1a1a1` and device B `b2b2b2b2b2b2b2b2`. T is `2026-12-28T12:00:00.000Z`.

| Name | Time | Counter | Writer | Stamp |
|---|---|---|---|---|
| s0 | T | 0 | A | `01a2bc8592000000a1a1a1a1a1a1a1a1` |
| s1 | T + 5 s | 0 | A | `01a2bc85a5880000a1a1a1a1a1a1a1a1` |
| s2 | T + 5 s | 0 | B | `01a2bc85a5880000b2b2b2b2b2b2b2b2` |
| s3 | T + 5 s | 1 | B | `01a2bc85a5880001b2b2b2b2b2b2b2b2` |
| s4 | T + 9 s | 0 | A | `01a2bc85b5280000a1a1a1a1a1a1a1a1` |
| s5 | T + 12 s | 0 | B | `01a2bc85c0e00000b2b2b2b2b2b2b2b2` |

### Merges

All states have `created` = s0. Each merge gives the same result in both directions.

**Both devices edit.** A has `title` = `[s1, "Shopping"]` and `body` = `[s0, ""]`. B has `title` = `[s2, "Food"]` and `body` = `[s3, "Milk"]`. Result: `title` = `[s2, "Food"]`, `body` = `[s3, "Milk"]`.

**One deletes, the other edits later.** A has `deleted` = s4 and no field. B has `title` = `[s0, "Groceries"]` and `body` = `[s5, "Milk"]`. Result: `deleted` = s4, `body` = `[s5, "Milk"]`, and no `title`. The document does not exist.

**One removes a field, the other edited it earlier.** A has `title` = `[s0, "Groceries"]` and `body` = `[s4]`. B has `title` = `[s2, "Food"]` and `body` = `[s3, "Milk"]`. Result: `title` = `[s2, "Food"]`, `body` = `[s4]`. The content is `{"title": "Food"}`.

### Event

The state, serialized:

```json
{"collection":"notes","created":"01a2bc8592000000a1a1a1a1a1a1a1a1","fields":{"body":["01a2bc8592000000a1a1a1a1a1a1a1a1",""],"title":["01a2bc8592000000a1a1a1a1a1a1a1a1","Groceries"]},"id":"k3f9","v":1}
```

| Name | Value |
|---|---|
| NIP-44 conversation key | `da28bd0c9aae581fa28b980d64ed4851d433d73030a188155a0fc63ad1e454b8` |
| NIP-44 nonce, for this test only | `0000000000000000000000000000000000000000000000000000000000000001` |
| `created_at` | `1798459200` |
| Event id | `243c7fcd14689f9dd298fbe6caf9cb773cea6deed0df7c12aae4569350b4d309` |

`content`:

```text
AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8bS8I7DTiC/dt1KCFLNs8aLbxzyeFjuqGrp32QLPWrtvlQjkNTeab1xoz+Qf7tdkUXThFzUzttMfyIakAnttK0UpFtidMKKqUVq7Ydl2MFzBhIJmBPKpNlgw9P56a78o+azHU5jleTsK5kjT4Y/L+o06sGorbk9IH6LyG7unyfEMEjhmE5Ta3y3OQE3ByEbxOBEukugNSNBdm3zh+E2fjJdNr1CeHGmErDdyciVcN0vW7sma0uwGeNWQIbjvRrEU5Yck/V3xDNlin+MUut3GyvlpF7vqQE1vIbFfAOk5rtDkhOLTpA4Kc9Kpbqzh2xbSEmygZEHgZ1xHmrcTOxfBqwYk
```

### File

| Name | Value |
|---|---|
| Content | `Hello, file` |
| Key | `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` |
| Nonce | `a0a1a2a3a4a5a6a7a8a9aaab` |
| Blob, hex | `ae7d10412ae722d90b09e2a1f806a1104dbcd3e188348f1f0053ce` |
| SHA-256 of the blob | `826c3b0a1563b44d0a746e0a2577fcd71fe32b5e5797c2cc44a7675a70c6ec3b` |

### Public file

With the secret key of the first table as the data key:

| Name | Value |
|---|---|
| Public file key | `2145b528e025c40442dea2994c8d46041e39eab5475e79664f4c7f47514f5a4f` |
| Its public key | `fde9be9ee96ae8843283b4182e87e4e5d71855ee981665fc5e877ed6a35cb9ce` |
| SHA-256 of `Hello, file` | `531f90a32bfb06e209864235fda0db8b27b43cec5b2fffbbba5a3c7d0776bd01` |

### Invite

```json
{"v":1,"owner":"dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659","seat":"c90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b14e5c9","providers":["wss://one.example.com"]}
```

```text
eyJ2IjoxLCJvd25lciI6ImRmZjFkNzdmMmE2NzFjNWYzNjE4MzcyNmRiMjM0MWJlNThmZWFlMWRhMmRlY2VkODQzMjQwZjdiNTAyYmE2NTkiLCJzZWF0IjoiYzkwZmRhYTIyMTY4YzIzNGM0YzY2MjhiODBkYzFjZDEyOTAyNGUwODhhNjdjYzc0MDIwYmJlYTYzYjE0ZTVjOSIsInByb3ZpZGVycyI6WyJ3c3M6Ly9vbmUuZXhhbXBsZS5jb20iXX0
```

### Address of a public space

For the owner `dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659` and the relay `wss://one.example.com`:

```text
unbackendspace1q80lr4ml9fn3chekrqmjdkergxl93l4wrk3dankcgvjq776s9wn9jamnwvaz7tm0dejjuetcv9khqmr99e3k7mg7jzkj2
```

### Event of a public space

Content, for the owner `dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659`:

```json
{"keys":["000000000000000000000000000000000000000000000000000000000000002a"],"members":{"dd308afec5777e13121fa72b9cc1b7cc0139715309b086c960e18fd969774eb8":{"role":"owner"}},"name":"My blog","providers":["wss://one.example.com","https://files.example.com"],"public":true,"v":1}
```

| Name | Value |
|---|---|
| `created_at` | `1800000000` |
| Event id | `e32189ba702fcd964daec998678c782700889ddaaca160f183cebee916a4977e` |

### Removed seats

| Removed seats | `removed` |
|---|---|
| None | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `dd308afec5777e13121fa72b9cc1b7cc0139715309b086c960e18fd969774eb8` | `c5b6d6acab330d6cf73c898eb5240bfdabeed69d6bfcfe868104ace0be7bc4e8` |
| The same and `dff1d77f2a671c5f36183726db2341be58feae1da2deced843240f7b502ba659` | `e1951a28aa57d1e3f71dfd6858012dc3fc4edd472ea8cf22a9b3f11cc90f9c84` |
