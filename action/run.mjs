import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import * as lib from "./lib.mjs";

const GITHUB_OUTPUT = process.env.GITHUB_OUTPUT;
const GITHUB_STEP_SUMMARY = process.env.GITHUB_STEP_SUMMARY;
const RUNNER_TEMP = process.env.RUNNER_TEMP || os.tmpdir();
const GITHUB_WORKSPACE = process.env.GITHUB_WORKSPACE || process.cwd();
const GITHUB_ACTION_PATH = process.env.GITHUB_ACTION_PATH || path.dirname(new URL(import.meta.url).pathname);
let testChildRef = null;
let daemonChildRef = null;

function readInput(name) {
  const envName = "INPUT_" + name.toUpperCase().replace(/-/g, "_");
  return process.env[envName];
}

function writeOutput(name, value) {
  const line = `${name}=${String(value).replace(/\r?\n/g, "%0A")}\n`;
  if (GITHUB_OUTPUT) fs.appendFileSync(GITHUB_OUTPUT, line);
  else process.stdout.write(line);
}

function writeSummary(text) {
  if (GITHUB_STEP_SUMMARY) fs.appendFileSync(GITHUB_STEP_SUMMARY, text + "\n");
  else process.stdout.write(text + "\n");
}

function fail(message, code = 1) {
  process.stderr.write(message + "\n");
  process.exit(code);
}

function validateInputs() {
  const inputs = {
    version: lib.validateVersion(readInput("version") || "latest"),
    commandRaw: readInput("command") || "node --test",
    runtime: lib.validateRuntime(readInput("runtime") || "node"),
    workspace: readInput("workspace") || ".",
    shards: lib.validateShards(readInput("shards") || "1"),
    cwd: readInput("cwd") || ".",
    files: lib.splitLines(readInput("files")),
    timeoutMs: lib.validateTimeoutMs(readInput("timeout-ms") || "30000"),
    memoryMiB: readInput("memory-mib") ? Number(readInput("memory-mib")) : undefined,
    cpu: readInput("cpu") ? Number(readInput("cpu")) : undefined,
    networkAllow: lib.splitLines(readInput("network-allow")),
    secrets: lib.splitLines(readInput("secrets")),
    envLines: lib.splitLines(readInput("env")),
    report: lib.validateReport(readInput("report") || "junit"),
    reportPath: readInput("report-path") || "sandbox-report.xml",
    allowDegradedFs: lib.parseBoolean(readInput("allow-degraded-fs") ?? "false", "allow-degraded-fs"),
    uploadArtifact: lib.parseBoolean(readInput("upload-artifact") ?? "true", "upload-artifact"),
    artifactName: readInput("artifact-name") || "sandbox-report",
    useLocal: lib.parseBoolean(readInput("use-local") ?? "false", "use-local"),
  };
  inputs.commandArgv = lib.parseCommand(inputs.commandRaw);
  inputs.envPairs = lib.parseEnvPairs(inputs.envLines);
  for (const s of inputs.secrets) lib.validateEnvName(s);
  if (inputs.memoryMiB !== undefined && (!Number.isFinite(inputs.memoryMiB) || inputs.memoryMiB < 64)) throw new Error(`invalid memory-mib: ${inputs.memoryMiB}`);
  if (inputs.cpu !== undefined && (!Number.isFinite(inputs.cpu) || inputs.cpu <= 0)) throw new Error(`invalid cpu: ${inputs.cpu}`);
  const workspaceAbs = path.resolve(GITHUB_WORKSPACE, inputs.workspace);
  const reportAbs = inputs.report === "text" ? "" : path.resolve(GITHUB_WORKSPACE, inputs.reportPath);
  const tempDir = fs.mkdtempSync(path.join(RUNNER_TEMP, "sb-action-"));
  fs.chmodSync(tempDir, 0o700);
  inputs.workspaceAbs = workspaceAbs;
  inputs.reportAbs = reportAbs;
  inputs.tempDir = tempDir;
  inputs.summaryPath = path.join(tempDir, "summary.json");
  return inputs;
}

async function download(url, dest) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        if (res.status === 404) throw new Error(`not found: ${url}`);
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      await fsp.writeFile(dest, buf);
      return buf;
    } catch (err) {
      if (attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

function getLatestTag() {
  // Follow redirect from releases/latest
  return new Promise((resolve, reject) => {
    const req = http.get("https://github.com/Migratedboy/nimpbox/releases/latest", (res) => {
      const loc = res.headers.location || "";
      const m = loc.match(/\/releases\/tag\/(.+)$/);
      res.resume();
      if (m) resolve(m[1]);
      else reject(new Error("could not resolve latest release tag"));
    });
    req.on("error", reject);
  });
}

async function resolveTag(version) {
  if (version.startsWith("v")) return version;
  if (/^\d+\.\d+\.\d+$/.test(version)) return "v" + version;
  if (/^\d+$/.test(version)) {
    // Query releases API for newest matching major
    const res = await fetch("https://api.github.com/repos/Migratedboy/nimpbox/releases");
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const json = await res.json();
    if (!Array.isArray(json)) throw new Error("unexpected GitHub API response");
    const tags = json.filter((r) => !r.prerelease).map((r) => r.tag_name).filter((t) => t.startsWith(`v${version}.`));
    tags.sort().reverse();
    if (tags.length === 0) throw new Error(`no release found for major ${version}`);
    return tags[0];
  }
  if (version === "latest") return await getLatestTag();
  // major.minor
  if (/^\d+\.\d+$/.test(version)) {
    const res = await fetch("https://api.github.com/repos/Migratedboy/nimpbox/releases");
    const json = await res.json();
    const tags = json.filter((r) => !r.prerelease).map((r) => r.tag_name).filter((t) => t.startsWith(`v${version}.`));
    tags.sort().reverse();
    if (tags.length === 0) throw new Error(`no release found for ${version}`);
    return tags[0];
  }
  throw new Error(`invalid version: ${version}`);
}

async function installNormal(inputs) {
  const tag = await resolveTag(inputs.version);
  const versionNoV = tag.replace(/^v/, "");
  const base = `https://github.com/Migratedboy/nimpbox/releases/download/${tag}`;
  const checksumsPath = path.join(inputs.tempDir, "SHA256SUMS");
  const sumsBuf = await download(`${base}/SHA256SUMS`, checksumsPath);
  const sumsText = sumsBuf.toString("utf8");
  const checksums = lib.parseChecksums(sumsText);
  let daemonPath;
  if (process.platform === "win32") {
    const winAsset = "sandboxd-windows-amd64.exe";
    const linuxAsset = "sandboxd-linux-amd64";
    daemonPath = path.join(inputs.tempDir, winAsset);
    const winBuf = await download(`${base}/${winAsset}`, daemonPath);
    lib.verifyChecksum(winAsset, winBuf, checksums);
    await fsp.chmod(daemonPath, 0o755);
    const linuxPath = path.join(inputs.tempDir, linuxAsset);
    const linuxBuf = await download(`${base}/${linuxAsset}`, linuxPath);
    lib.verifyChecksum(linuxAsset, linuxBuf, checksums);
    await fsp.chmod(linuxPath, 0o755);
  } else {
    const platform = lib.resolvePlatform(process.platform, process.arch);
    const assetName = platform.asset;
    daemonPath = path.join(inputs.tempDir, assetName);
    const binBuf = await download(`${base}/${assetName}`, daemonPath);
    lib.verifyChecksum(assetName, binBuf, checksums);
    await fsp.chmod(daemonPath, 0o755);
  }
  // smoke check
  const smoke = spawnSync(daemonPath, ["version"], { encoding: "utf8", shell: process.platform === "win32" });
  if (smoke.status !== 0) throw new Error(`daemon smoke check failed: ${smoke.stderr || smoke.stdout}`);
  // npm install
  const npmDir = path.join(inputs.tempDir, "npm");
  await fsp.mkdir(npmDir, { recursive: true });
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const tarballName = `nimpbox-${versionNoV}.tgz`;
  const tarballPath = path.join(inputs.tempDir, tarballName);
  const tarballBuf = await download(`${base}/${tarballName}`, tarballPath);
  lib.verifyChecksum(tarballName, tarballBuf, checksums);
  const npm = spawnSync(npmCmd, ["install", "--prefix", npmDir, "--no-save", "--ignore-scripts", tarballPath], {
    stdio: "pipe",
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (npm.status !== 0) throw new Error(`npm install failed: ${npm.stderr || npm.stdout}`);
  const cliJs = path.join(npmDir, "node_modules", "nimpbox", "dist", "cli.js");
  if (!fs.existsSync(cliJs)) throw new Error("CLI entry not found after npm install");
  // version check
  const cliVersion = spawnSync(process.execPath, [cliJs, "--version"], { encoding: "utf8" });
  const daemonVersionOut = smoke.stdout || "";
  // daemon version string contains protocol version; npm package version separate. Skip strict match here.
  return { daemonPath, cliJs };
}

async function installLocal(inputs) {
  const repoRoot = GITHUB_WORKSPACE;
  const daemonName = process.platform === "win32" ? "sandboxd.exe" : "sandboxd";
  const daemonPath = path.join(inputs.tempDir, daemonName);
  const build = spawnSync("go", ["build", "-buildvcs=false", "-o", daemonPath, "./cmd/sandboxd"], { cwd: repoRoot, stdio: "pipe", encoding: "utf8" });
  if (build.status !== 0) throw new Error(`go build failed: ${build.stderr || build.stdout}`);
  await fsp.chmod(daemonPath, 0o755);
  if (process.platform === "win32") {
    const linuxName = "sandboxd-linux-amd64";
    const linuxPath = path.join(inputs.tempDir, linuxName);
    const linuxBuild = spawnSync("go", ["build", "-buildvcs=false", "-o", linuxPath, "./cmd/sandboxd"], {
      cwd: repoRoot,
      stdio: "pipe",
      encoding: "utf8",
      env: { ...process.env, GOOS: "linux", GOARCH: "amd64" },
    });
    if (linuxBuild.status !== 0) throw new Error(`go build (linux) failed: ${linuxBuild.stderr || linuxBuild.stdout}`);
    await fsp.chmod(linuxPath, 0o755);
  }
  let cliJs = path.join(repoRoot, "sdk", "typescript", "dist", "cli.js");
  if (!fs.existsSync(cliJs)) {
    const sdkDir = path.join(repoRoot, "sdk", "typescript");
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const npmInstall = spawnSync(npmCmd, ["install"], { cwd: sdkDir, stdio: "pipe", encoding: "utf8", shell: process.platform === "win32" });
    if (npmInstall.status !== 0) throw new Error(`npm install (sdk) failed: ${npmInstall.stderr}`);
    const buildSdk = spawnSync(npmCmd, ["run", "build"], { cwd: sdkDir, stdio: "pipe", encoding: "utf8", shell: process.platform === "win32" });
    if (buildSdk.status !== 0) throw new Error(`sdk build failed: ${buildSdk.stderr}`);
  }
  if (!fs.existsSync(cliJs)) throw new Error("CLI entry not found");
  return { daemonPath, cliJs };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function startDaemon(inputs, daemonPath, secretsPath) {
  const port = await freePort();
  const endpoint = `tcp://127.0.0.1:${port}`;
  const logPath = path.join(inputs.tempDir, "sandboxd.log");
  const logFd = fs.openSync(logPath, "w", 0o600);
  const args = ["serve", "--listen", endpoint, "--idle-ttl", "120"];
  if (secretsPath) args.push("--secrets-file", secretsPath);
  if (inputs.allowDegradedFs) args.push("--allow-degraded-fs");
  const token = crypto.randomBytes(24).toString("hex");
  const env = { ...process.env, SANDBOX_ENGINE_TOKEN: token, SANDBOX_ENGINE_ENDPOINT: endpoint };
  const child = spawn(daemonPath, args, { stdio: ["ignore", logFd, logFd], env, detached: false });
  try { fs.closeSync(logFd); } catch {}
  daemonChildRef = child;
  // readiness
  const cliJs = inputs.cliJs;
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const tail = fs.readFileSync(logPath, "utf8").split(/\n/).slice(-40).join("\n");
      throw new Error(`daemon exited early:\n${tail}`);
    }
    const ping = spawnSync(process.execPath, [cliJs, "ping"], { env, encoding: "utf8", timeout: 5000 });
    if (ping.status === 0) { ready = true; break; }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!ready) {
    const tail = fs.readFileSync(logPath, "utf8").split(/\n/).slice(-40).join("\n");
    throw new Error(`daemon not ready after 30s:\n${tail}`);
  }
  return { child, endpoint, token, logPath };
}

async function runTests(inputs, daemonInfo) {
  const env = { ...process.env, SANDBOX_ENGINE_ENDPOINT: daemonInfo.endpoint, SANDBOX_ENGINE_TOKEN: daemonInfo.token };
  const args = lib.buildTestArgs(inputs);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [inputs.cliJs, ...args], { stdio: "inherit", env });
    testChildRef = child;
    child.on("close", (code, signal) => {
      let exitCode = code;
      if (code === null) {
        exitCode = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
      }
      resolve(exitCode);
    });
  });
}

async function main() {
  let inputs;
  try {
    inputs = validateInputs();
  } catch (err) {
    fail(err.message, 2);
  }

  // secrets
  let secretsPath = null;
  try {
    if (inputs.secrets.length > 0) {
      const secretMap = {};
      for (const name of inputs.secrets) {
        const val = process.env[name];
        if (val === undefined || val === "") throw new Error(`missing secret env var: ${name}`);
        secretMap[name] = val;
      }
      secretsPath = path.join(inputs.tempDir, "secrets.json");
      await fsp.writeFile(secretsPath, JSON.stringify(secretMap), { mode: 0o600 });
      await fsp.chmod(inputs.tempDir, 0o700);
    }
  } catch (err) {
    fail(err.message, 1);
  }

  let daemonInfo = null;
  let exitCode = 1;
  let cancelled = false;
  const cleanupSecrets = () => { if (secretsPath) { try { fs.unlinkSync(secretsPath); } catch {} } };
  const onSignal = (sig) => {
    if (cancelled) return;
    cancelled = true;
    if (testChildRef) { try { testChildRef.kill(sig); } catch {} }
    if (daemonChildRef) { try { daemonChildRef.kill(sig); } catch {} }
    if (daemonInfo && daemonInfo.child) { try { daemonInfo.child.kill(sig); } catch {} }
    cleanupSecrets();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  try {
    const installed = inputs.useLocal ? await installLocal(inputs) : await installNormal(inputs);
    inputs.daemonPath = installed.daemonPath;
    inputs.cliJs = installed.cliJs;
    daemonInfo = await startDaemon(inputs, installed.daemonPath, secretsPath);
    exitCode = await runTests(inputs, daemonInfo);
  } catch (err) {
    process.stderr.write(err.message + "\n");
    exitCode = 1;
  } finally {
    if (daemonChildRef) { try { daemonChildRef.kill("SIGTERM"); } catch {} }
    if (daemonInfo && daemonInfo.child) {
      try { daemonInfo.child.kill("SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, 1000));
      try { daemonInfo.child.kill("SIGKILL"); } catch {}
    }
    cleanupSecrets();
    // keep daemon log
  }

  // write outputs
  writeOutput("exit-code", exitCode);
  writeOutput("daemon-log", daemonInfo ? daemonInfo.logPath : "");
  if (inputs.report !== "text" && inputs.reportAbs) {
    writeOutput("report-path", inputs.reportAbs);
  } else {
    writeOutput("report-path", "");
  }
  let result = "failed";
  if (exitCode === 0) result = "passed";
  writeOutput("result", result);

  // summary
  let summary = null;
  try {
    if (fs.existsSync(inputs.summaryPath)) {
      summary = JSON.parse(fs.readFileSync(inputs.summaryPath, "utf8"));
    }
  } catch {}
  const md = lib.renderSummaryMarkdown(summary, inputs);
  writeSummary(md);

  process.exit(exitCode);
}

main();
