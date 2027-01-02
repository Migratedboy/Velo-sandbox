import { CommandBuildError, normalizeRuntimeName } from "./wrappers.js";

export const RESERVED_ENV_NAMES = ["SB_SHARD_INDEX", "SB_SHARD_TOTAL", "SB_TEST_TARGETS"] as const;

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isReservedEnvName(name: string): boolean {
  return (RESERVED_ENV_NAMES as readonly string[]).includes(name);
}

export function parseEnvAssignments(entries: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const index = entry.indexOf("=");
    if (index <= 0) throw new CommandBuildError(`invalid --env value ${JSON.stringify(entry)}; expected KEY=VALUE`);
    const key = entry.slice(0, index);
    const value = entry.slice(index + 1);
    if (!ENV_NAME.test(key)) throw new CommandBuildError(`invalid env variable name ${JSON.stringify(key)}`);
    if (isReservedEnvName(key)) {
      throw new CommandBuildError(`env var ${key} is reserved by sb test and cannot be set with --env`);
    }
    if (value.includes("\0")) {
      throw new CommandBuildError(`env value for ${key} must not contain NUL bytes`);
    }
    if (Buffer.byteLength(value, "utf8") > 32768) {
      throw new CommandBuildError(`env value for ${key} exceeds 32768 bytes`);
    }
    env[key] = value;
  }
  return env;
}

export function buildShardEnv(
  userEnv: Record<string, string>,
  index: number,
  total: number,
  targets: string[],
): Record<string, string> {
  const env: Record<string, string> = { ...userEnv };
  env.SB_SHARD_INDEX = String(index);
  env.SB_SHARD_TOTAL = String(total);
  env.SB_TEST_TARGETS = targets.join("\n");
  return env;
}

export function isPythonRuntime(runtime: string): boolean {
  try {
    return normalizeRuntimeName(runtime) === "python";
  } catch {
    return false;
  }
}

export function isNodeRuntime(runtime: string): boolean {
  try {
    return normalizeRuntimeName(runtime) === "node";
  } catch {
    return false;
  }
}
