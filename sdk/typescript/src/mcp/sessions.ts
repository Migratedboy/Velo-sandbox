import { cancelledError, McpToolError } from "./policy.js";
import type { SandboxLike } from "./types.js";

export interface SessionMeta {
  sandboxId: string;
  workspace: string;
  runtime: string;
  createdAt: string;
  lastUsedAt: string;
}

interface QueueJob {
  run: (signal?: AbortSignal) => Promise<unknown>;
  resolve: (value: any) => void;
  reject: (reason?: unknown) => void;
  signal?: AbortSignal;
}

interface SessionEntry {
  sandbox: SandboxLike;
  meta: SessionMeta;
  queue: QueueJob[];
  running: boolean;
}

export class SessionStore {
  private readonly entries = new Map<string, SessionEntry>();

  add(sandbox: SandboxLike, meta: SessionMeta): void {
    this.entries.set(meta.sandboxId, { sandbox, meta, queue: [], running: false });
  }

  entry(sandboxId: string): { sandbox: SandboxLike; meta: SessionMeta } | undefined {
    const found = this.entries.get(sandboxId);
    return found ? { sandbox: found.sandbox, meta: found.meta } : undefined;
  }

  touch(sandboxId: string): void {
    const found = this.entries.get(sandboxId);
    if (found) found.meta.lastUsedAt = new Date().toISOString();
  }

  remove(sandboxId: string): void {
    const found = this.entries.get(sandboxId);
    if (!found) return;
    this.entries.delete(sandboxId);
    for (const job of found.queue.splice(0)) {
      job.reject(new McpToolError("NOT_FOUND", "sandbox is no longer active; start a new sandbox"));
    }
  }

  list(): SessionMeta[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.meta }));
  }

  count(): number {
    return this.entries.size;
  }

  all(): Array<{ sandboxId: string; sandbox: SandboxLike }> {
    return [...this.entries.entries()].map(([sandboxId, entry]) => ({ sandboxId, sandbox: entry.sandbox }));
  }

  /** Serialize operations on one sandbox. Queued calls can be cancelled before they start. */
  enqueue<T>(sandboxId: string, jobFn: (signal?: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const entry = this.entries.get(sandboxId);
    if (!entry) {
      return Promise.reject(new McpToolError("SANDBOX_NOT_OWNED", `sandbox ${JSON.stringify(sandboxId)} is not active or not owned by this server`));
    }
    if (signal?.aborted) return Promise.reject(cancelledError());
    return new Promise<T>((resolve, reject) => {
      let job!: QueueJob;
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        const index = entry.queue.indexOf(job);
        if (index >= 0) {
          entry.queue.splice(index, 1);
          cleanup();
          reject(cancelledError());
        }
      };
      job = {
        run: jobFn,
        resolve: (value: T) => {
          cleanup();
          resolve(value);
        },
        reject: (reason?: unknown) => {
          cleanup();
          reject(reason);
        },
        signal,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.queue.push(job);
      this.pump(entry);
    });
  }

  private pump(entry: SessionEntry): void {
    if (entry.running) return;
    const job = entry.queue.shift();
    if (!job) return;
    if (job.signal?.aborted) {
      job.reject(cancelledError());
      this.pump(entry);
      return;
    }
    entry.running = true;
    Promise.resolve()
      .then(() => job.run(job.signal))
      .then(job.resolve, job.reject)
      .finally(() => {
        entry.running = false;
        this.pump(entry);
      });
  }
}
