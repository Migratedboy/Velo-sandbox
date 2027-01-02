import { compareByteOrder, TestingError } from "./discover.js";
import type { ShardPlan } from "./types.js";
import { shellQuoteArg } from "./wrappers.js";

export function validateShards(shards: number): void {
  if (!Number.isSafeInteger(shards) || shards < 1 || shards > 64) {
    throw new TestingError("INVALID_REQUEST", `--shards must be an integer between 1 and 64: ${String(shards)}`);
  }
}

/** Deterministic round-robin shard plan. */
export function planShards(targets: string[], shards: number): ShardPlan[] {
  validateShards(shards);
  const sorted = [...targets].sort(compareByteOrder);
  const plans: ShardPlan[] = Array.from({ length: shards }, (_, index) => ({
    index,
    total: shards,
    targets: [],
  }));
  for (let i = 0; i < sorted.length; i++) {
    plans[i % shards].targets.push(sorted[i]);
  }
  return plans;
}

export interface ResolveCommandOptions {
  noTargets: boolean;
  shell: boolean;
}

/**
 * Resolve {targets} placeholders and append targets. For shell mode the result is
 * ["/bin/sh", "-c", line] with every argument shell-quoted.
 */
export function resolveCommand(command: string[], targets: string[], options: ResolveCommandOptions): string[] {
  if (command.length === 0) throw new TestingError("INVALID_REQUEST", "command must not be empty");
  if (options.noTargets) {
    return options.shell ? shellCommand(command) : [...command];
  }

  const hasExact = command.some((arg) => arg === "{targets}");
  const hasEmbedded = command.some((arg) => arg !== "{targets}" && arg.includes("{targets}"));

  if (hasEmbedded && !options.shell) {
    throw new TestingError(
      "INVALID_REQUEST",
      "'{targets}' inside an argument needs --shell or a standalone {targets} argument",
    );
  }

  const items: Array<{ value: string; raw: boolean }> = [];
  if (hasExact) {
    for (const arg of command) {
      if (arg === "{targets}") {
        for (const target of targets) items.push({ value: target, raw: false });
      } else {
        items.push({ value: arg, raw: false });
      }
    }
  } else if (hasEmbedded) {
    for (const arg of command) {
      if (arg.includes("{targets}")) {
        const [first, ...rest] = arg.split("{targets}");
        let raw = first.length > 0 ? shellQuoteArg(first) : "";
        raw += targets.map(shellQuoteArg).join(" ");
        for (const part of rest) if (part.length > 0) raw += shellQuoteArg(part);
        items.push({ value: raw, raw: true });
      } else {
        items.push({ value: arg, raw: false });
      }
    }
  } else {
    for (const arg of command) items.push({ value: arg, raw: false });
    for (const target of targets) items.push({ value: target, raw: false });
  }

  if (!options.shell) return items.map((item) => item.value);
  const line = items.map((item) => (item.raw ? item.value : shellQuoteArg(item.value))).join(" ");
  return ["/bin/sh", "-c", line];
}

function shellCommand(command: string[]): string[] {
  return ["/bin/sh", "-c", command.map(shellQuoteArg).join(" ")];
}
