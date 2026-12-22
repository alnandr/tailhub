import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ServerResponse } from 'node:http';
import { sha256Hex } from '../src/auth.js';
import { ChangeFeed, MAX_EVENT_STREAMS } from '../src/events.js';
import { createHub, type Hub } from '../src/http.js';

const ADMIN = 'test-admin-token-0123456789abcdef';
const APP_TOKEN = 'notes-app-token-fedcba9876543210';

let dataDir: string;
let hub: Hub;
let base: string;

function call(pathname: string, method = 'GET', body?: unknown, token = ADMIN) {
  return fetch(`${base}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function register(app: string, extra: Record<string, unknown> = {}) {
  return call(`/v1/apps/${app}`, 'PUT', {
    app,
    collections: { notes: {} },
    tokens: [sha256Hex(APP_TOKEN)],
    ...extra,
  });
}

function push(app: string, id: string, baseRevision: number, payload: unknown = { body: 'secret text' }) {
  return call(`/v1/apps/${app}/notes/${id}`, 'PUT', { title: id, payload, baseRevision });
}

/** Read a change stream on demand, so tests can wait for what they expect. */
async function subscribe(app: string, token = APP_TOKEN) {
  const controller = new AbortController();
  const res = await fetch(`${base}/v1/events/${app}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const stream = {
    res,
    text: '',
    ended: false,
    async until(done: () => boolean) {
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        while (!done()) {
          const chunk = await reader.read();
          if (chunk.done) {
            stream.ended = true;
            assert.ok(done(), `stream ended early: ${stream.text}`);
            return;
          }
          stream.text += decoder.decode(chunk.value, { stream: true });
        }
      } finally {
        clearTimeout(timer);
      }
    },
    changes(): Array<Record<string, unknown>> {
      return stream.text
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
    },
    close: () => controller.abort(),
  };
  return stream;
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tailhub-events-'));
  hub = createHub({ dataDir, adminToken: ADMIN, quiet: true, eventHeartbeatMs: 40 });
  const { port } = await hub.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
  await register('notes');
});

afterEach(async () => {
  await hub.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('change stream', () => {
  it('requires a token for a registered app', async () => {
    assert.equal((await fetch(`${base}/v1/events/notes`)).status, 401);
    assert.equal((await call('/v1/events/notes', 'GET', undefined, 'wrong')).status, 401);
    assert.equal((await call('/v1/events/missing')).status, 404);
    await register('other', { tokens: [] });
    assert.equal((await call('/v1/events/other', 'GET', undefined, APP_TOKEN)).status, 401);
  });

  it('announces pushes, deletes and imports as metadata without payloads', async () => {
    await register('other');
    const stream = await subscribe('notes');
    assert.match(stream.res.headers.get('content-type') ?? '', /^text\/event-stream/);

    await push('other', 'elsewhere', 0);
    await push('notes', 'a', 0);
    await call('/v1/apps/notes/notes/a?baseRevision=1', 'DELETE');
    await call('/v1/apps/notes/bundle', 'PUT', {
      artifacts: [{ collection: 'notes', id: 'b', payload: {}, baseRevision: 0 }],
    });
    await stream.until(() => stream.changes().length >= 3);

    assert.deepEqual(
      stream.changes().map((c) => [c.app, c.id, c.revision, c.deleted]),
      [
        ['notes', 'a', 1, false],
        ['notes', 'a', 2, true],
        ['notes', 'b', 1, false],
      ]
    );
    assert.ok(!stream.text.includes('secret text'));
    assert.ok(stream.changes().every((c) => !('payload' in c)));
    stream.close();
  });

  it('stays quiet for a refused push', async () => {
    await push('notes', 'a', 0);
    const stream = await subscribe('notes');
    assert.equal((await push('notes', 'a', 0)).status, 409);
    await push('notes', 'b', 0);
    await stream.until(() => stream.changes().length >= 1);
    assert.deepEqual(stream.changes().map((c) => c.id), ['b']);
    stream.close();
  });

  it('gives no slot to a listener that already disconnected', () => {
    const feed = new ChangeFeed(async () => null, 1000);
    const gone = { destroyed: true } as ServerResponse;
    for (let i = 0; i <= MAX_EVENT_STREAMS; i += 1) feed.open('notes', gone, () => true);
    assert.equal(feed.full, false);
  });

  it('sends keep-alive pings', async () => {
    const stream = await subscribe('notes');
    await stream.until(() => stream.text.includes(': ping'));
    stream.close();
  });

  for (const [label, revoke] of [
    ['its tokens are revoked', () => call('/v1/apps/notes/tokens', 'DELETE')],
    ['a manifest update drops its token', () => register('notes', { tokens: [] })],
    ['the app is unregistered', () => call('/v1/apps/notes', 'DELETE')],
  ] as const) {
    it(`closes a stream when ${label}`, async () => {
      const stream = await subscribe('notes');
      await revoke();
      await stream.until(() => stream.ended);
    });
  }

  it('sends nothing to a token removed by hand from the manifest file', async () => {
    const admin = await subscribe('notes', ADMIN);
    const stream = await subscribe('notes');
    const file = path.join(dataDir, 'apps', 'notes.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as { tokens: string[] };
    manifest.tokens = [];
    await fs.writeFile(file, JSON.stringify(manifest), 'utf8');

    await push('notes', 'a', 0);
    await stream.until(() => stream.ended);
    assert.deepEqual(stream.changes(), []);
    await admin.until(() => admin.changes().length === 1);
    admin.close();
  });

  it('does not take the name of a collection called "events"', async () => {
    await register('calendar', { collections: { events: {} } });
    const listed = await call('/v1/apps/calendar/events', 'GET', undefined, APP_TOKEN);
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), { artifacts: [] });
  });

  it('ends open streams as soon as the hub closes', async () => {
    const stream = await subscribe('notes');
    const started = Date.now();
    const closed = hub.close();
    await stream.until(() => stream.ended);
    await closed;
    assert.ok(Date.now() - started < 1500, 'close() waited for the grace period');
  });
});
