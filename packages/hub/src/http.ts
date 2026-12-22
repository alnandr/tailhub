/**
 * The Tailhub HTTP surface. Zero dependencies — node:http and hand-rolled
 * validation keep the whole trusted computing base auditable in one sitting.
 *
 * Routes:
 *   GET  /health                                       liveness (no auth)
 *   GET  /v1/hub                                       hub overview (admin)
 *   GET  /v1/apps                                      list manifests (admin)
 *   GET  /v1/apps/:app                                 manifest (admin or app)
 *   PUT  /v1/apps/:app                                 register manifest (admin)
 *   DEL  /v1/apps/:app                                 unregister (admin; data kept)
 *   GET  /v1/apps/:app/bundle                          full export
 *   PUT  /v1/apps/:app/bundle                          bulk import
 *   GET  /v1/apps/:app/:collection                     list artifact metadata
 *   GET  /v1/apps/:app/:collection/:id                 latest revision (ETag/304)
 *   PUT  /v1/apps/:app/:collection/:id                 push revision (409 conflict)
 *   DEL  /v1/apps/:app/:collection/:id                 tombstone
 *   GET  /v1/apps/:app/:collection/:id/history         retained revisions
 *   GET  /v1/apps/:app/:collection/:id/history/:rev    one retained revision
 *   GET  /v1/events/:app                               change stream (SSE)
 *   GET  /                                             admin console
 *   GET  /sdk/tailhub-client.js                        browser SDK (+ modules)
 *   GET  /apps/:app/*                                  app static files (www: true)
 */

import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate, extractToken, sha256Hex, type AuthResult } from './auth.js';
import { ChangeFeed } from './events.js';
import { isValidAppName, isValidArtifactId, isValidCollectionName } from './ids.js';
import {
  deleteManifest,
  listManifests,
  loadManifest,
  publicManifest,
  saveManifest,
  validateManifest,
  wwwDir,
  type AppManifest,
  type CollectionPolicy,
} from './manifests.js';
import { NO_FRAMING_HEADERS, serveFile, serveStaticTree } from './static.js';
import {
  ArtifactIdCollisionError,
  ArtifactStore,
  CorruptArtifactError,
  toMeta,
  type CollectionLimits,
  type EncryptionMeta,
  type BundleEntry,
  type StoredArtifact,
  type WriteContext,
} from './store.js';
import { TAILHUB_NAME, TAILHUB_VERSION } from './version.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const SDK_FILES = new Set(['tailhub-client.js', 'index.js', 'crypto.js', 'browser.js']);

export type HubOptions = {
  dataDir: string;
  adminToken: string;
  maxRequestBytes?: number;
  defaultMaxArtifactBytes?: number;
  defaultHistoryKeep?: number;
  corsOrigins?: '*' | string[];
  trustTailscaleHeaders?: boolean;
  quiet?: boolean;
  /** How long close() lets in-flight requests finish before cutting them off. */
  shutdownGraceMs?: number;
  /** Keep-alive interval on change streams. */
  eventHeartbeatMs?: number;
};

export type Hub = {
  server: http.Server;
  store: ArtifactStore;
  dataDir: string;
  listen(port: number, host: string): Promise<{ port: number; host: string }>;
  /** Idempotent: repeated calls share one shutdown. */
  close(): Promise<void>;
};

const HEADERS_TIMEOUT_MS = 30_000;
/** Generous enough for a max-size (25 MiB) upload from a phone on a slow link. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const DEFAULT_EVENT_HEARTBEAT_MS = 25_000;

class HttpProblem extends Error {
  constructor(
    public status: number,
    public errorLabel: string,
    message: string
  ) {
    super(message);
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {}
): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  // Refuse a declared oversize body before reading any of it. The unread
  // body is why the 413 response closes the connection (see the handler).
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpProblem(413, 'Payload too large', `Request body exceeds ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) {
      throw new HttpProblem(413, 'Payload too large', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(buffer);
  }
  if (size === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpProblem(400, 'Invalid JSON', 'Request body is not valid JSON.');
  }
}

function makeEtag(record: StoredArtifact): string {
  return `"${record.revision}-${record.hash ? record.hash.slice(7, 19) : 'del'}"`;
}

/** If-None-Match uses weak comparison (RFC 9110 13.1.2): ignore `W/`. */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((s) => s.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === etag || candidate === '*');
}

/**
 * Metadata fields are shown in consoles, apps, and logs: collapse control
 * characters (C0 and DEL) to spaces, trim, cap, and drop empty results.
 */
function cleanText(value: string, maxLength: number): string | undefined {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, maxLength).trim();
  return cleaned || undefined;
}

const ISO_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Device clocks drift; beyond this a future updatedAt is treated as bogus. */
const MAX_UPDATED_AT_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Lists sort by updatedAt, so an arbitrary client string could pin or bury
 * entries. Keep only ISO 8601 date-times not far in the future, stored in
 * UTC `toISOString()` form; anything else falls back to the hub's clock.
 */
function normalizeUpdatedAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 64 || !ISO_DATE_TIME.test(value.trim())) {
    return undefined;
  }
  const time = Date.parse(value.trim());
  if (!Number.isFinite(time) || time > Date.now() + MAX_UPDATED_AT_SKEW_MS) return undefined;
  return new Date(time).toISOString();
}

function validateEncryptionMeta(value: unknown): EncryptionMeta | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpProblem(400, 'Invalid encryption', 'encryption must be null or an envelope object.');
  }
  const v = value as Record<string, unknown>;
  if (
    (v.v !== 1 && v.v !== 2) ||
    typeof v.algo !== 'string' ||
    v.algo.length > 32 ||
    typeof v.kdf !== 'string' ||
    v.kdf.length > 32 ||
    !Number.isInteger(v.iterations) ||
    (v.iterations as number) < 1 ||
    (v.iterations as number) > 10_000_000 ||
    typeof v.salt !== 'string' ||
    v.salt.length > 128 ||
    typeof v.iv !== 'string' ||
    v.iv.length > 64
  ) {
    throw new HttpProblem(400, 'Invalid encryption', 'encryption envelope has an invalid shape.');
  }
  return {
    v: v.v as 1 | 2,
    algo: v.algo,
    kdf: v.kdf,
    iterations: v.iterations as number,
    salt: v.salt,
    iv: v.iv,
  };
}

function assertEncryptionPolicy(
  policy: CollectionPolicy,
  collection: string,
  encryption: EncryptionMeta | null,
  artifact?: string
): void {
  const subject = artifact ? ` (bundle entry "${artifact}")` : '';
  if (policy.encryption === 'required' && !encryption) {
    throw new HttpProblem(
      400,
      'Encryption required',
      `Collection "${collection}" only accepts end-to-end encrypted payloads${subject}.`
    );
  }
  if (policy.encryption === 'none' && encryption) {
    throw new HttpProblem(
      400,
      'Encryption not allowed',
      `Collection "${collection}" does not accept encrypted payloads${subject}.`
    );
  }
}

type PushBody = {
  title: string;
  updatedAt?: string;
  payload: unknown;
  encryption: EncryptionMeta | null;
  baseRevision: number;
  force: boolean;
  deviceId?: string;
  deviceName?: string;
};

function validatePushBody(value: unknown): PushBody {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpProblem(400, 'Invalid body', 'Push body must be a JSON object.');
  }
  const v = value as Record<string, unknown>;
  if (!('payload' in v) || v.payload === undefined) {
    throw new HttpProblem(400, 'Missing payload', 'Push body must include a "payload".');
  }
  if (!Number.isInteger(v.baseRevision) || (v.baseRevision as number) < 0) {
    throw new HttpProblem(
      400,
      'Missing baseRevision',
      'Push body must include an integer "baseRevision" (0 when creating).'
    );
  }
  const title = typeof v.title === 'string' ? cleanText(v.title, 200) ?? '' : 'Untitled';
  const updatedAt = normalizeUpdatedAt(v.updatedAt);
  const deviceId = typeof v.deviceId === 'string' ? cleanText(v.deviceId, 128) : undefined;
  const deviceName = typeof v.deviceName === 'string' ? cleanText(v.deviceName, 128) : undefined;
  return {
    title,
    updatedAt,
    payload: v.payload,
    encryption: validateEncryptionMeta(v.encryption),
    baseRevision: v.baseRevision as number,
    force: v.force === true,
    deviceId,
    deviceName,
  };
}

function headerString(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (typeof value === 'string') return cleanText(value, 128);
  if (Array.isArray(value) && value[0]) return cleanText(String(value[0]), 128);
  return undefined;
}

export function createHub(options: HubOptions): Hub {
  const dataDir = options.dataDir;
  const maxRequestBytes = options.maxRequestBytes ?? 25 * 1024 * 1024;
  const defaultMaxArtifactBytes = options.defaultMaxArtifactBytes ?? 10 * 1024 * 1024;
  const defaultHistoryKeep = options.defaultHistoryKeep ?? 20;
  const corsOrigins =
    options.corsOrigins === undefined || options.corsOrigins === '*'
      ? '*'
      : options.corsOrigins.map((origin) => origin.trim().replace(/\/+$/, ''));
  const trustTailscaleHeaders = options.trustTailscaleHeaders === true;
  const quiet = options.quiet === true;
  const adminTokenHash = sha256Hex(options.adminToken);
  const feed = new ChangeFeed(
    (app) => loadManifest(dataDir, app),
    options.eventHeartbeatMs ?? DEFAULT_EVENT_HEARTBEAT_MS
  );
  const store = new ArtifactStore(dataDir, (change) => feed.publish(change));
  const bootedAt = Date.now();

  function applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (!origin) return;
    if (corsOrigins !== '*' && !corsOrigins.includes(origin)) return;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, If-None-Match, X-Tailhub-Token, X-Tailhub-Device, X-Tailhub-Device-Name'
    );
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  function writeContext(req: IncomingMessage, body?: PushBody): WriteContext {
    return {
      deviceId: headerString(req, 'x-tailhub-device') ?? body?.deviceId,
      deviceName: headerString(req, 'x-tailhub-device-name') ?? body?.deviceName,
      tailscaleUser: trustTailscaleHeaders ? headerString(req, 'tailscale-user-login') : undefined,
    };
  }

  function limitsFor(manifest: AppManifest, collection: string): CollectionLimits {
    const policy = manifest.collections[collection] ?? {};
    return {
      maxBytes: policy.maxBytes ?? defaultMaxArtifactBytes,
      historyKeep: policy.historyKeep ?? defaultHistoryKeep,
    };
  }

  function requireAuth(req: IncomingMessage, manifest: AppManifest | null): AuthResult {
    const auth = authenticate(extractToken(req), adminTokenHash, manifest);
    if (!auth) {
      throw new HttpProblem(
        401,
        'Unauthorized',
        'Invalid or missing token. Send "Authorization: Bearer <token>".'
      );
    }
    return auth;
  }

  function requireAdmin(auth: AuthResult): void {
    if (auth?.level !== 'admin') {
      throw new HttpProblem(403, 'Forbidden', 'The hub admin token is required for this route.');
    }
  }

  async function handleArtifactApi(
    req: IncomingMessage,
    res: ServerResponse,
    segments: string[],
    url: URL
  ): Promise<void> {
    // segments: ['v1', 'apps', app, ...]
    const appName = segments[2] ?? '';
    if (!isValidAppName(appName)) {
      throw new HttpProblem(
        400,
        'Invalid app name',
        'App names are 1-64 chars of lowercase a-z, 0-9, or hyphen.'
      );
    }
    const manifest = await loadManifest(dataDir, appName);
    const auth = requireAuth(req, manifest);

    if (segments.length === 3) {
      if (req.method === 'GET') {
        if (!manifest) throw new HttpProblem(404, 'Not found', `App "${appName}" is not registered.`);
        return sendJson(res, 200, publicManifest(manifest));
      }
      if (req.method === 'PUT') {
        requireAdmin(auth);
        const body = await readJsonBody(req, maxRequestBytes);
        const result = validateManifest(body, appName);
        if (!result.ok) throw new HttpProblem(400, 'Invalid manifest', result.message);
        // The public manifest view never echoes digests, so console updates
        // (and any client that round-trips that view) omit `tokens`. Dropping
        // them would revoke every device. An explicit `tokens` array, including
        // `[]`, still replaces the stored digests.
        const tokensOmitted =
          typeof body !== 'object' || body === null || Array.isArray(body) || !('tokens' in body);
        if (tokensOmitted && manifest?.tokens) {
          result.manifest.tokens = [...manifest.tokens];
        }
        await saveManifest(dataDir, result.manifest);
        await feed.revalidate(appName);
        return sendJson(res, 200, { ok: true, app: publicManifest(result.manifest) });
      }
      if (req.method === 'DELETE') {
        requireAdmin(auth);
        const deleted = await deleteManifest(dataDir, appName);
        if (!deleted) throw new HttpProblem(404, 'Not found', `App "${appName}" is not registered.`);
        await feed.revalidate(appName);
        return sendJson(res, 200, { ok: true, note: 'Manifest removed; stored artifacts were kept on disk.' });
      }
      throw new HttpProblem(405, 'Method not allowed', 'Use GET, PUT, or DELETE.');
    }

    if (!manifest) {
      throw new HttpProblem(
        404,
        'Not found',
        `App "${appName}" is not registered on this hub. Register a manifest first (PUT /v1/apps/${appName}).`
      );
    }

    // DELETE /v1/apps/:app/tokens — revoke every app token, keeping the rest of
    // the manifest (including a launchUrl the public view hides). Collection
    // routes at this depth are GET-only, so a collection named "tokens" is
    // unaffected.
    if (segments.length === 4 && segments[3] === 'tokens' && req.method === 'DELETE') {
      requireAdmin(auth);
      const revoked = manifest.tokens?.length ?? 0;
      const updated: AppManifest = { ...manifest, tokens: [] };
      await saveManifest(dataDir, updated);
      await feed.revalidate(appName);
      return sendJson(res, 200, { ok: true, revoked, app: publicManifest(updated) });
    }

    // /v1/apps/:app/bundle
    if (segments.length === 4 && segments[3] === 'bundle') {
      if (req.method === 'GET') {
        return sendJson(res, 200, await store.bundle(appName));
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req, maxRequestBytes);
        if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).artifacts)) {
          throw new HttpProblem(400, 'Invalid body', 'Bundle body must be { artifacts: [...] }.');
        }
        const force = (body as Record<string, unknown>).force === true;
        const rawEntries = (body as { artifacts: unknown[] }).artifacts;
        if (rawEntries.length === 0) {
          throw new HttpProblem(400, 'Empty bundle', 'Bundle "artifacts" array is empty.');
        }
        const deletions = (body as Record<string, unknown>).deletions === true;
        const entries: BundleEntry[] = [];
        const skipped: string[] = [];
        for (const rawEntry of rawEntries) {
          if (typeof rawEntry !== 'object' || rawEntry === null) {
            throw new HttpProblem(400, 'Invalid bundle entry', 'Each bundle entry must be an object.');
          }
          const e = rawEntry as Record<string, unknown>;
          const collection = typeof e.collection === 'string' ? e.collection : '';
          if (!isValidCollectionName(collection) || !manifest.collections[collection]) {
            throw new HttpProblem(400, 'Invalid bundle entry', `Unknown collection "${collection}".`);
          }
          const id = typeof e.id === 'string' ? e.id : '';
          if (!isValidArtifactId(id)) {
            throw new HttpProblem(400, 'Invalid bundle entry', `Invalid artifact id "${id}".`);
          }
          // Deletions never propagate implicitly from a backup file: tombstones
          // are replayed only when the importer asks with `deletions: true`.
          if (e.deleted === true) {
            if (!deletions) {
              skipped.push(`${collection}/${id}`);
              continue;
            }
            const baseRevision = Number.isInteger(e.baseRevision) ? (e.baseRevision as number) : undefined;
            if (!force && baseRevision === undefined) {
              throw new HttpProblem(
                400,
                'Invalid bundle entry',
                `Deletion of "${collection}/${id}" needs baseRevision (or force).`
              );
            }
            entries.push({ deletion: true, collection, id, baseRevision });
            continue;
          }
          // A raw exported bundle carries "revision", not "baseRevision"; with
          // force (disaster restore) the check is skipped anyway.
          const entryValue =
            force && !Number.isInteger(e.baseRevision) ? { ...e, baseRevision: 0 } : e;
          const push = validatePushBody(entryValue);
          assertEncryptionPolicy(
            manifest.collections[collection] ?? {},
            collection,
            push.encryption,
            id
          );
          entries.push({
            collection,
            id,
            title: push.title,
            updatedAt: push.updatedAt,
            payload: push.payload,
            encryption: push.encryption,
            baseRevision: push.baseRevision,
          });
        }
        const result = await store.putBundle(appName, entries, {
          ...writeContext(req),
          force,
        }, (collection) => limitsFor(manifest, collection));
        const applied = result.written + result.deleted;
        const status = result.conflicts.length > 0 && applied === 0 ? 409 : 200;
        return sendJson(res, status, {
          ok: result.conflicts.length === 0,
          written: result.written,
          deleted: result.deleted,
          conflicts: result.conflicts,
          skipped: [...skipped, ...result.missing],
        });
      }
      throw new HttpProblem(405, 'Method not allowed', 'Use GET or PUT.');
    }

    const collection = segments[3] ?? '';
    if (!isValidCollectionName(collection)) {
      throw new HttpProblem(
        400,
        'Invalid collection',
        'Collection names are 1-64 chars of lowercase a-z, 0-9, or hyphen.'
      );
    }
    const policy = manifest.collections[collection];
    if (!policy) {
      throw new HttpProblem(
        404,
        'Unknown collection',
        `App "${appName}" has no collection "${collection}". Add it to the app manifest.`
      );
    }
    const limits = limitsFor(manifest, collection);

    if (segments.length === 4) {
      if (req.method !== 'GET') throw new HttpProblem(405, 'Method not allowed', 'Use GET.');
      const includeDeleted = url.searchParams.get('includeDeleted') === '1';
      return sendJson(res, 200, {
        artifacts: await store.list(appName, collection, { includeDeleted }),
      });
    }

    const id = segments[4] ?? '';
    if (!isValidArtifactId(id)) {
      throw new HttpProblem(
        400,
        'Invalid artifact id',
        'Artifact ids are 1-128 chars of letters, digits, dot, underscore, or hyphen (no leading dot).'
      );
    }

    if (segments.length === 5) {
      if (req.method === 'GET') {
        const record = await store.get(appName, collection, id);
        if (!record) throw new HttpProblem(404, 'Not found', 'No such artifact.');
        if (record.deleted) {
          return sendJson(res, 410, {
            error: 'Gone',
            message: 'Artifact was deleted.',
            artifact: toMeta(record),
          });
        }
        const etag = makeEtag(record);
        res.setHeader('ETag', etag);
        if (etagMatches(req.headers['if-none-match'] as string | undefined, etag)) {
          res.writeHead(304);
          res.end();
          return;
        }
        return sendJson(res, 200, record);
      }
      if (req.method === 'PUT') {
        const body = validatePushBody(await readJsonBody(req, maxRequestBytes));
        assertEncryptionPolicy(policy, collection, body.encryption);
        const result = await store.put(
          {
            app: appName,
            collection,
            id,
            title: body.title,
            updatedAt: body.updatedAt,
            payload: body.payload,
            encryption: body.encryption,
            baseRevision: body.baseRevision,
          },
          { ...writeContext(req, body), force: body.force },
          limits
        );
        if (!result.ok) {
          if (result.reason === 'conflict') {
            return sendJson(res, 409, {
              error: 'Conflict',
              message: result.message,
              remote: result.remote,
            });
          }
          return sendJson(res, 413, {
            error: 'Payload too large',
            message: result.message,
            maxBytes: result.maxBytes,
          });
        }
        res.setHeader('ETag', makeEtag(result.record));
        return sendJson(res, 200, {
          ok: true,
          created: result.created,
          artifact: toMeta(result.record),
        });
      }
      if (req.method === 'DELETE') {
        const baseRaw = url.searchParams.get('baseRevision');
        const baseRevision = baseRaw === null ? undefined : Number(baseRaw);
        if (baseRevision !== undefined && (!Number.isInteger(baseRevision) || baseRevision < 0)) {
          throw new HttpProblem(400, 'Invalid baseRevision', 'baseRevision must be a non-negative integer.');
        }
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const result = await store.remove(
          appName,
          collection,
          id,
          { ...writeContext(req), force, baseRevision },
          limits
        );
        if (!result.ok) {
          if (result.reason === 'not-found') throw new HttpProblem(404, 'Not found', 'No such artifact.');
          return sendJson(res, 409, {
            error: 'Conflict',
            message: result.message,
            remote: result.remote,
          });
        }
        return sendJson(res, 200, { ok: true, artifact: toMeta(result.record) });
      }
      throw new HttpProblem(405, 'Method not allowed', 'Use GET, PUT, or DELETE.');
    }

    if (segments[5] === 'history' && req.method === 'GET') {
      if (segments.length === 6) {
        return sendJson(res, 200, { revisions: await store.history(appName, collection, id) });
      }
      if (segments.length === 7) {
        const revision = Number(segments[6]);
        if (!Number.isInteger(revision) || revision < 1) {
          throw new HttpProblem(400, 'Invalid revision', 'Revision must be a positive integer.');
        }
        const record = await store.historyRevision(appName, collection, id, revision);
        if (!record) throw new HttpProblem(404, 'Not found', 'That revision is not retained.');
        return sendJson(res, 200, record);
      }
    }

    throw new HttpProblem(404, 'Not found', 'Unknown route.');
  }

  async function handleEvents(
    req: IncomingMessage,
    res: ServerResponse,
    appName: string
  ): Promise<void> {
    if (!isValidAppName(appName)) {
      throw new HttpProblem(
        400,
        'Invalid app name',
        'App names are 1-64 chars of lowercase a-z, 0-9, or hyphen.'
      );
    }
    const manifest = await loadManifest(dataDir, appName);
    requireAuth(req, manifest);
    if (!manifest) throw new HttpProblem(404, 'Not found', `App "${appName}" is not registered.`);
    if (feed.full) {
      throw new HttpProblem(503, 'Unavailable', 'No more change streams can be opened right now.');
    }
    const token = extractToken(req);
    feed.open(appName, res, (current) => authenticate(token, adminTokenHash, current) !== null);
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    segments: string[],
    url: URL
  ): Promise<void> {
    if (segments[1] === 'hub' && segments.length === 2 && req.method === 'GET') {
      requireAdmin(requireAuth(req, null));
      const manifests = await listManifests(dataDir);
      return sendJson(res, 200, {
        ok: true,
        name: TAILHUB_NAME,
        version: TAILHUB_VERSION,
        uptimeSeconds: Math.round((Date.now() - bootedAt) / 1000),
        apps: manifests.length,
        artifacts: await store.countArtifacts(),
        storage: 'local-disk',
      });
    }
    if (segments[1] === 'apps' && segments.length === 2 && req.method === 'GET') {
      requireAdmin(requireAuth(req, null));
      const manifests = await listManifests(dataDir);
      return sendJson(res, 200, { apps: manifests.map(publicManifest) });
    }
    // Outside /v1/apps/:app/ so that no collection name is taken.
    if (segments[1] === 'events' && segments.length === 3 && req.method === 'GET') {
      return handleEvents(req, res, segments[2] ?? '');
    }
    if (segments[1] === 'apps' && segments.length >= 3) {
      return handleArtifactApi(req, res, segments, url);
    }
    throw new HttpProblem(404, 'Not found', 'Unknown route.');
  }

  function parseRequestUrl(target: string): URL {
    // "//host/path" is protocol-relative: URL would read the first segment as
    // a hostname and silently route to a different path.
    if (!target.startsWith('//') && URL.canParse(target, 'http://tailhub.internal')) {
      return new URL(target, 'http://tailhub.internal');
    }
    throw new HttpProblem(400, 'Invalid URL', 'The request URL could not be parsed.');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = parseRequestUrl(req.url ?? '/');
    const segments = url.pathname
      .split('/')
      .filter(Boolean)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      });

    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const readMethod = req.method === 'GET' || req.method === 'HEAD';

    if (url.pathname === '/health' && readMethod) {
      return sendJson(res, 200, { status: 'ok', name: TAILHUB_NAME, version: TAILHUB_VERSION });
    }

    if (segments[0] === 'v1') {
      return handleApi(req, res, segments, url);
    }

    if (readMethod) {
      if (url.pathname === '/' || url.pathname === '/console') {
        const ok = await serveFile(res, path.join(moduleDir, 'console.html'), {
          contentType: 'text/html; charset=utf-8',
          headers: NO_FRAMING_HEADERS,
        });
        if (ok) return;
        throw new HttpProblem(404, 'Not found', 'Console asset missing from this build.');
      }
      if (segments[0] === 'sdk' && segments.length === 2 && SDK_FILES.has(segments[1] ?? '')) {
        const ok = await serveFile(res, path.join(moduleDir, 'sdk', segments[1] ?? ''));
        if (ok) return;
        throw new HttpProblem(404, 'Not found', 'SDK asset missing from this build.');
      }
      if (segments[0] === 'apps' && segments.length >= 2) {
        const appName = segments[1] ?? '';
        if (isValidAppName(appName)) {
          const manifest = await loadManifest(dataDir, appName);
          if (manifest?.www === true) {
            // Without the slash, the page's relative links and service worker
            // would resolve against /apps/ instead of the app.
            if (segments.length === 2 && !url.pathname.endsWith('/')) {
              res.writeHead(308, { Location: `/apps/${appName}/${url.search}` });
              res.end();
              return;
            }
            const ok = await serveStaticTree(res, wwwDir(dataDir, appName), segments.slice(2).join('/'));
            if (ok) return;
          }
        }
        throw new HttpProblem(404, 'Not found', 'No static app is served at this path.');
      }
    }

    throw new HttpProblem(404, 'Not found', 'Unknown route.');
  }

  const server = http.createServer((req, res) => {
    const started = Date.now();
    if (!quiet) {
      res.on('finish', () => {
        const pathname = (req.url ?? '/').split('?')[0];
        console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
      });
    }
    handle(req, res).catch((error: unknown) => {
      if (res.writableEnded) return;
      if (error instanceof HttpProblem) {
        // After a 413 the rest of the body is unread; closing the connection
        // stops Node from draining (reading) an oversized upload to reuse it.
        const headers: Record<string, string> = error.status === 413 ? { Connection: 'close' } : {};
        return sendJson(res, error.status, { error: error.errorLabel, message: error.message }, headers);
      }
      if (error instanceof CorruptArtifactError) {
        return sendJson(res, 422, { error: 'Corrupt artifact', message: error.message });
      }
      if (error instanceof ArtifactIdCollisionError) {
        return sendJson(res, 409, { error: 'Artifact id collision', message: error.message });
      }
      console.error('tailhub: unhandled request error', error);
      return sendJson(res, 500, {
        error: 'Internal error',
        message: 'Unexpected server error.',
      });
    });
  });

  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;

  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  let closing: Promise<void> | null = null;

  return {
    server,
    store,
    dataDir,
    listen(port: number, host: string) {
      return new Promise((resolve, reject) => {
        const onStartupError = (error: Error) => reject(error);
        server.once('error', onStartupError);
        server.listen(port, host, () => {
          // The startup listener would otherwise swallow every later server
          // error by rejecting an already-settled promise.
          server.off('error', onStartupError);
          server.on('error', (error) => console.error('tailhub: server error', error));
          const address = server.address();
          const boundPort = typeof address === 'object' && address ? address.port : port;
          resolve({ port: boundPort, host });
        });
      });
    },
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        // Change streams never finish on their own; end them first.
        feed.close();
        const force = setTimeout(() => server.closeAllConnections(), shutdownGraceMs);
        force.unref();
        server.close((error) => {
          clearTimeout(force);
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
            reject(error);
          } else {
            resolve();
          }
        });
        server.closeIdleConnections();
      });
      return closing;
    },
  };
}
