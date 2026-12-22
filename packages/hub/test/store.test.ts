import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ArtifactIdCollisionError, ArtifactStore, CorruptArtifactError } from '../src/store.js';

const LIMITS = { maxBytes: 1024 * 1024, historyKeep: 3 };

let root: string;
let store: ArtifactStore;
let n = 0;

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'tailhub-store-'));
});
after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  n += 1;
  store = new ArtifactStore(path.join(root, `case-${n}`));
});

function input(id: string, payload: unknown, baseRevision: number) {
  return {
    app: 'demo',
    collection: 'items',
    id,
    title: `Item ${id}`,
    payload,
    encryption: null,
    baseRevision,
  };
}

describe('ArtifactStore put/get', () => {
  it('creates at revision 1 and reads back the payload', async () => {
    const result = await store.put(input('a', { x: 1 }, 0), {}, LIMITS);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.record.revision, 1);
    assert.equal(result.created, true);
    assert.ok(result.record.hash?.startsWith('sha256:'));

    const read = await store.get('demo', 'items', 'a');
    assert.deepEqual(read?.payload, { x: 1 });
    assert.equal(read?.deleted, false);
  });

  it('rejects a stale baseRevision with the winning metadata', async () => {
    await store.put(input('a', { x: 1 }, 0), {}, LIMITS);
    await store.put(input('a', { x: 2 }, 1), {}, LIMITS);
    const stale = await store.put(input('a', { x: 99 }, 1), {}, LIMITS);
    assert.ok(!stale.ok);
    if (stale.ok) return;
    assert.equal(stale.reason, 'conflict');
    if (stale.reason !== 'conflict') return;
    assert.equal(stale.remote.revision, 2);
  });

  it('force-writes without a matching baseRevision', async () => {
    await store.put(input('a', { x: 1 }, 0), {}, LIMITS);
    const forced = await store.put(input('a', { x: 7 }, 0), { force: true }, LIMITS);
    assert.ok(forced.ok);
    if (!forced.ok) return;
    assert.equal(forced.record.revision, 2);
  });

  it('enforces the collection size limit', async () => {
    const result = await store.put(
      input('big', 'y'.repeat(200), 0),
      {},
      { maxBytes: 100, historyKeep: 0 }
    );
    assert.ok(!result.ok);
    if (result.ok) return;
    assert.equal(result.reason, 'too-large');
  });

  it('records device attribution', async () => {
    const result = await store.put(
      input('a', {}, 0),
      { deviceId: 'dev-1', deviceName: 'alans-phone' },
      LIMITS
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.record.deviceName, 'alans-phone');
  });
});

describe('ArtifactStore delete + tombstones', () => {
  it('tombstones with a revision check, then resurrects', async () => {
    await store.put(input('a', { x: 1 }, 0), {}, LIMITS);

    const wrongBase = await store.remove('demo', 'items', 'a', { baseRevision: 5 }, LIMITS);
    assert.ok(!wrongBase.ok);

    const removed = await store.remove('demo', 'items', 'a', { baseRevision: 1 }, LIMITS);
    assert.ok(removed.ok);
    if (!removed.ok) return;
    assert.equal(removed.record.deleted, true);
    assert.equal(removed.record.revision, 2);

    const listed = await store.list('demo', 'items');
    assert.equal(listed.length, 0);
    const withDeleted = await store.list('demo', 'items', { includeDeleted: true });
    assert.equal(withDeleted.length, 1);

    const again = await store.remove('demo', 'items', 'a', { baseRevision: 2 }, LIMITS);
    assert.ok(!again.ok && again.reason === 'not-found');

    // Resurrect: base on the tombstone revision, created flag set again.
    const back = await store.put(input('a', { x: 2 }, 2), {}, LIMITS);
    assert.ok(back.ok);
    if (!back.ok) return;
    assert.equal(back.record.revision, 3);
    assert.equal(back.created, true);
  });
});

describe('ArtifactStore history', () => {
  it('retains the newest historyKeep revisions', async () => {
    for (let i = 0; i < 5; i += 1) {
      const result = await store.put(input('a', { v: i }, i), {}, LIMITS);
      assert.ok(result.ok);
    }
    const history = await store.history('demo', 'items', 'a');
    assert.deepEqual(history.map((h) => h.revision), [5, 4, 3]);

    const r4 = await store.historyRevision('demo', 'items', 'a', 4);
    assert.deepEqual(r4?.payload, { v: 3 });
    assert.equal(await store.historyRevision('demo', 'items', 'a', 1), null);
  });

  it('keeps no history when historyKeep is 0', async () => {
    await store.put(input('a', { v: 1 }, 0), {}, { ...LIMITS, historyKeep: 0 });
    assert.deepEqual(await store.history('demo', 'items', 'a'), []);
  });
});

describe('ArtifactStore corruption handling', () => {
  it('quarantines unparseable records during list instead of failing', async () => {
    await store.put(input('good', { ok: true }, 0), {}, LIMITS);
    const dir = path.join(root, `case-${n}`, 'data', 'demo', 'items');
    await fs.writeFile(path.join(dir, 'bad.json'), '{ not json', 'utf8');

    const listed = await store.list('demo', 'items');
    assert.deepEqual(listed.map((m) => m.id), ['good']);

    const names = await fs.readdir(dir);
    assert.ok(names.some((name) => name.includes('.corrupt-')));
    assert.ok(!names.includes('bad.json'));
  });

  it('quarantines a corrupt record on get', async () => {
    const dir = path.join(root, `case-${n}`, 'data', 'demo', 'items');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'bad.json'), '{ not json', 'utf8');
    await assert.rejects(() => store.get('demo', 'items', 'bad'), CorruptArtifactError);
    const names = await fs.readdir(dir);
    assert.ok(!names.includes('bad.json'));
    assert.ok(names.some((name) => name.startsWith('bad.json.corrupt-')));
  });

  it('rejects a record whose stored id does not match the requested id', async () => {
    const created = await store.put(input('Ab', { x: 1 }, 0), {}, LIMITS);
    assert.ok(created.ok);
    const file = path.join(root, `case-${n}`, 'data', 'demo', 'items', 'Ab.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { id: string };
    raw.id = 'aB';
    await fs.writeFile(file, JSON.stringify(raw), 'utf8');
    await assert.rejects(
      () => store.get('demo', 'items', 'Ab'),
      (error: unknown) => {
        assert.ok(error instanceof ArtifactIdCollisionError);
        assert.equal(error.storedId, 'aB');
        assert.equal(error.requestedId, 'Ab');
        return true;
      }
    );
    // The colliding file is still the original record, not quarantined.
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).id, 'aB');
  });

  it('applies the id check to history reads', async () => {
    const created = await store.put(input('Hx', { x: 1 }, 0), {}, LIMITS);
    assert.ok(created.ok);
    const file = path.join(
      root, `case-${n}`, 'data', 'demo', 'items', '.history', 'Hx', 'r000000001.json'
    );
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { id: string };
    raw.id = 'hX';
    await fs.writeFile(file, JSON.stringify(raw), 'utf8');

    await assert.rejects(() => store.history('demo', 'items', 'Hx'), ArtifactIdCollisionError);
    await assert.rejects(
      () => store.historyRevision('demo', 'items', 'Hx', 1),
      ArtifactIdCollisionError
    );
    // Left in place for the stored id rather than quarantined.
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).id, 'hX');
  });
});

describe('ArtifactStore read errors', () => {
  const skip =
    process.platform === 'win32' || process.getuid?.() === 0
      ? 'needs POSIX permissions as a non-root user'
      : false;

  it('does not quarantine a healthy record it cannot read', { skip }, async () => {
    await store.put(input('a', { x: 1 }, 0), {}, LIMITS);
    const dir = path.join(root, `case-${n}`, 'data', 'demo', 'items');
    const current = path.join(dir, 'a.json');
    const revision = path.join(dir, '.history', 'a', 'r000000001.json');
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      await fs.chmod(current, 0o000);
      await fs.chmod(revision, 0o000);
      await assert.rejects(() => store.list('demo', 'items'), /EACCES/);
      await assert.rejects(() => store.history('demo', 'items', 'a'), /EACCES/);
      await assert.rejects(() => store.bundle('demo'), /EACCES/);
      // The hub overview still answers; it only leaves the file out of the count.
      assert.equal(await store.countArtifacts(), 0);
    } finally {
      console.error = original;
      await fs.chmod(current, 0o600);
      await fs.chmod(revision, 0o600);
    }
    assert.equal((await store.list('demo', 'items')).length, 1);
    assert.equal((await store.history('demo', 'items', 'a')).length, 1);
    assert.ok(!(await fs.readdir(dir)).some((name) => name.includes('.corrupt-')));
  });

  it('continues revision numbers after a current record is quarantined', async () => {
    for (let i = 0; i < 3; i += 1) await store.put(input('a', { v: i }, i), {}, LIMITS);
    const file = path.join(root, `case-${n}`, 'data', 'demo', 'items', 'a.json');
    await fs.writeFile(file, '{ not json', 'utf8');
    await assert.rejects(() => store.get('demo', 'items', 'a'), CorruptArtifactError);

    const again = await store.put(input('a', { v: 'new' }, 0), {}, LIMITS);
    assert.ok(again.ok);
    if (!again.ok) return;
    assert.equal(again.record.revision, 4);
    const history = await store.history('demo', 'items', 'a');
    assert.deepEqual(history.map((h) => h.revision), [4, 3, 2]);
  });
});

describe('ArtifactStore bundles', () => {
  it('exports live records and tombstones, imports with per-entry conflicts', async () => {
    await store.put(input('a', { v: 1 }, 0), {}, LIMITS);
    await store.put(input('b', { v: 2 }, 0), {}, LIMITS);
    await store.remove('demo', 'items', 'b', { baseRevision: 1 }, LIMITS);

    const bundle = await store.bundle('demo');
    assert.equal(bundle.artifacts.length, 2);
    assert.ok(bundle.artifacts.some((a) => a.deleted));

    const result = await store.putBundle(
      'demo',
      [
        { collection: 'items', id: 'a', title: 'A', payload: { v: 9 }, encryption: null, baseRevision: 0 },
        { collection: 'items', id: 'c', title: 'C', payload: { v: 3 }, encryption: null, baseRevision: 0 },
      ],
      {},
      () => LIMITS
    );
    assert.equal(result.written, 1); // "a" conflicts (hub at r1), "c" is new
    assert.equal(result.conflicts.length, 1);
    assert.match(result.conflicts[0] ?? '', /items\/a/);
  });

  it('counts live artifacts only', async () => {
    await store.put(input('a', {}, 0), {}, LIMITS);
    await store.put(input('b', {}, 0), {}, LIMITS);
    await store.remove('demo', 'items', 'b', { baseRevision: 1 }, LIMITS);
    assert.equal(await store.countArtifacts(), 1);
    assert.equal(await store.countArtifacts('demo'), 1);
    assert.equal(await store.countArtifacts('other'), 0);
  });
});
