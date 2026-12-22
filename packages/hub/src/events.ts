/**
 * Change notifications over server-sent events. Streams carry artifact
 * metadata only, never payloads, and nothing is replayed: a client re-lists
 * after each (re)connection to cover what it missed.
 */

import type { ServerResponse } from 'node:http';
import type { AppManifest } from './manifests.js';
import type { ArtifactMeta } from './store.js';

export const MAX_EVENT_STREAMS = 100;
/** A reader this far behind is dropped; it reconnects and re-lists. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

type Stream = {
  res: ServerResponse;
  authorized: (manifest: AppManifest) => boolean;
};

export class ChangeFeed {
  private streams = new Map<string, Set<Stream>>();
  private count = 0;
  private queue: Promise<void> = Promise.resolve();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(
    private readonly loadApp: (app: string) => Promise<AppManifest | null>,
    private readonly heartbeatMs: number
  ) {}

  get full(): boolean {
    return this.closed || this.count >= MAX_EVENT_STREAMS;
  }

  open(app: string, res: ServerResponse, authorized: Stream['authorized']): void {
    // Gone while its token was being checked: 'close' already fired, so
    // registering it would hold a slot forever.
    if (res.destroyed) return;
    const stream: Stream = { res, authorized };
    let set = this.streams.get(app);
    if (!set) this.streams.set(app, (set = new Set()));
    set.add(stream);
    this.count += 1;
    res.on('close', () => this.drop(app, stream));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(': connected\n\n');
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const name of this.streams.keys()) this.send(name, ': ping\n\n');
      }, this.heartbeatMs);
      this.heartbeat.unref();
    }
  }

  publish(change: ArtifactMeta): void {
    this.send(change.app, `event: change\ndata: ${JSON.stringify(change)}\n\n`);
  }

  /** Close streams whose app or token is gone. Call after manifest changes. */
  revalidate(app: string): Promise<void> {
    return this.send(app, '');
  }

  close(): void {
    this.closed = true;
    for (const [app, set] of this.streams) {
      for (const stream of set) {
        stream.res.end();
        this.drop(app, stream);
      }
    }
  }

  /**
   * One queue keeps events in write order. Every send re-reads the manifest,
   * so a revoked token receives nothing more, even after a hand edit.
   */
  private send(app: string, chunk: string): Promise<void> {
    if (!this.streams.has(app)) return Promise.resolve();
    this.queue = this.queue
      .then(async () => {
        const manifest = await this.loadApp(app);
        for (const stream of this.streams.get(app) ?? []) {
          if (!manifest || !stream.authorized(manifest)) {
            stream.res.end();
            this.drop(app, stream);
          } else if (stream.res.writableLength > MAX_BUFFERED_BYTES) {
            stream.res.destroy();
            this.drop(app, stream);
          } else if (chunk) {
            stream.res.write(chunk);
          }
        }
      })
      .catch((error: unknown) => console.error('tailhub: could not notify subscribers', error));
    return this.queue;
  }

  private drop(app: string, stream: Stream): void {
    const set = this.streams.get(app);
    if (!set?.delete(stream)) return;
    this.count -= 1;
    if (set.size === 0) this.streams.delete(app);
    if (this.count === 0) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }
}
