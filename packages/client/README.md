# @tailhub/client

Universal client SDK for a [Tailhub](https://www.npmjs.com/package/tailhub)
artifact sync hub — the self-hosted backend for private, local-first apps on
your Tailscale network. Dependency-free; runs in browsers, Node ≥ 22, and
React Native. Also served by every hub at `/sdk/tailhub-client.js`, so PWAs
can use it without a bundler.

```js
import { TailhubClient, sealPayload, openPayload } from '@tailhub/client';

const hub = new TailhubClient({
  baseUrl: 'https://desktop.tailnet.ts.net',
  app: 'notes',
  token: appToken,
  deviceName: 'alans-phone',
});

// create / update with conflict safety (409 carries the winning revision)
await hub.push('notes', id, { payload: { body }, baseRevision: 0, title: 'Groceries' });

// cheap polling with ETags
const result = await hub.pull('notes', id, { etag: lastEtag });
if (!result.notModified) render(result.record);

// or be told when something changes. Events are not replayed, so list again
// after every reconnect. Call stop() when done or while the page is hidden.
const stop = hub.watch({ onConnect: refresh, onChange: refresh });

// end-to-end encrypted (hub sees ciphertext only), bound to this artifact
const context = { app: 'notes', collection: 'notes', id };
const sealed = await sealPayload({ body }, passphrase, context);
await hub.push('notes', id, { payload: sealed.payload, encryption: sealed.encryption, baseRevision: rev });
const pulled = await hub.pull('notes', id);
if (!pulled.notModified) await openPayload(pulled.record, passphrase, { context });
```

Entry points:

- `@tailhub/client` — `TailhubClient` (push/pull/list/history/restore/bundles/watch),
  `TailhubError` with conflict metadata, retry helpers, token utilities
- `@tailhub/client/crypto` — `sealPayload`/`openPayload` passphrase E2E
  encryption (PBKDF2 + AES-256-GCM). Pass `{ app, collection, id }` to bind
  the ciphertext to its artifact (v2 envelope); `requireBound: true` on open
  refuses unbound v1 envelopes.
- `@tailhub/client/browser` — localStorage plumbing a PWA wants: hub
  URL/token settings, device identity, revision/etag tracking, pending-push
  queue, sync health

Docs, hub setup, and a complete single-file example app:
**[project README](https://github.com/alnandr/tailhub#readme)**. MIT.
