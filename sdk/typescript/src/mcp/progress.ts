import type { NotificationSender } from "./types.js";

const MAX_MESSAGE_BYTES = 4096;
const TRUNCATED = "\n...[truncated]";

function truncateBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= limit) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

/** Coalesces stdout/stderr chunks into throttled MCP progress notifications. */
export class ProgressReporter {
  private chunks: Array<{ stream: string; data: string }> = [];
  private timer: NodeJS.Timeout | undefined;
  private progress = 0;
  private stopped = false;
  private readonly token?: string | number;
  private readonly sender?: NotificationSender;
  private readonly intervalMs: number;
  private chain: Promise<void> = Promise.resolve();

  constructor(token: string | number | undefined, sender: NotificationSender | undefined, intervalMs: number) {
    this.token = token;
    this.sender = sender;
    this.intervalMs = intervalMs;
  }

  get enabled(): boolean {
    return this.token !== undefined && this.sender !== undefined && !this.stopped;
  }

  push(stream: "stdout" | "stderr", data: string): void {
    if (!this.enabled || data.length === 0) return;
    this.chunks.push({ stream, data });
    if (!this.timer) {
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          this.scheduleFlush();
        },
        this.intervalMs <= 0 ? 0 : this.intervalMs,
      );
      this.timer.unref?.();
    }
  }

  private scheduleFlush(): void {
    const pending = this.chunks;
    this.chunks = [];
    if (pending.length === 0 || !this.enabled) return;
    this.chain = this.chain
      .then(async () => {
        if (this.stopped || !this.sender || this.token === undefined) return;
        const combined = pending.map((item) => `${item.stream}: ${item.data}`).join("");
        let message = combined;
        if (Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES) {
          message = truncateBytes(message, MAX_MESSAGE_BYTES - Buffer.byteLength(TRUNCATED, "utf8")) + TRUNCATED;
        }
        this.progress += 1;
        try {
          await this.sender({
            method: "notifications/progress",
            params: { progressToken: this.token, progress: this.progress, message },
          });
        } catch {
          // Client disconnected or notification failed; never break the run.
        }
      })
      .catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.stopped) this.scheduleFlush();
    await this.chain;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.chunks = [];
  }

  async finish(): Promise<void> {
    await this.flush();
    this.stop();
  }
}
