import type { TestReport } from "./types.js";

/**
 * Adapter interface for per-test reporters planned after v1.
 * v1 reporters stay shard-level; future Node/pytest adapters implement this.
 */
export interface TestReporterAdapter {
  readonly name: string;
  render(report: TestReport): string;
}
