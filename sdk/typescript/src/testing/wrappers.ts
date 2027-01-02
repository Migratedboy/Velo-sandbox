/** Shell-word parsing and runtime command wrappers used by `sb test` and MCP `command` mode. */

export class CommandBuildError extends Error {}

/** Parse a simple shell-like command line into argv. No expansion, globs, pipes, or redirects. */
export function parseShellWords(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        const next = input[++i];
        if (next === undefined) throw new CommandBuildError("unterminated escape in command");
        if (next === '"' || next === "\\" || next === "$" || next === "`") current += next;
        else if (next === "\n") {
          // line continuation
        } else {
          current += "\\" + next;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\") {
      const next = input[++i];
      if (next === undefined) throw new CommandBuildError("unterminated escape in command");
      current += next;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote !== null) throw new CommandBuildError("unterminated quote in command");
  if (started) args.push(current);
  return args;
}

export function normalizeRuntimeName(runtime: string): string {
  const key = runtime.trim().toLowerCase();
  switch (key) {
    case "node":
    case "nodejs":
    case "node20":
    case "node22":
    case "node24":
      return "node";
    case "python":
    case "python3":
    case "python312":
    case "python313":
    case "python314":
      return "python";
    case "bash":
    case "bash5":
    case "bash52":
    case "bash5.2":
      return "bash";
    case "ruby":
    case "ruby3":
      return "ruby";
    case "php":
    case "php8":
      return "php";
    case "go":
    case "golang":
      return "go";
    case "rust":
    case "rustc":
    case "rs":
      return "rust";
    case "java":
      return "java";
    default:
      throw new CommandBuildError(`unsupported runtime "${runtime}" for command mode`);
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

/** Quote one argument for /bin/sh. Keeps hostile characters inside a single word. */
export function shellQuoteArg(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

const shellQuote = shellQuoteArg;

function rustQuote(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

function javaQuote(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (value[i] === '"') out += '\\"';
    else if (value[i] === "\\") out += "\\\\";
    else if (value[i] === "\n") out += "\\n";
    else if (value[i] === "\r") out += "\\r";
    else if (value[i] === "\t") out += "\\t";
    else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += value[i];
  }
  return out + '"';
}

const MAX_CODE_BYTES = 1 << 20;

/**
 * Build a program for the selected runtime that runs argv as a child process,
 * inherits stdio, and propagates the exit code. No host shell is used.
 */
export function buildCommandProgram(runtime: string, argv: string[]): string {
  if (argv.length === 0) throw new CommandBuildError("command must not be empty");
  if (argv.some((arg) => arg.includes("\0"))) throw new CommandBuildError("command arguments must not contain NUL bytes");
  const name = normalizeRuntimeName(runtime);
  let code: string;
  switch (name) {
    case "node":
      code = buildNode(argv);
      break;
    case "python":
      code = buildPython(argv);
      break;
    case "bash":
      code = buildBash(argv);
      break;
    case "ruby":
      code = buildRuby(argv);
      break;
    case "php":
      code = buildPhp(argv);
      break;
    case "go":
      code = buildGo(argv);
      break;
    case "rust":
      code = buildRust(argv);
      break;
    case "java":
      code = buildJava(argv);
      break;
    default:
      throw new CommandBuildError(`unsupported runtime "${runtime}"`);
  }
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
    throw new CommandBuildError(`command wrapper exceeds the ${MAX_CODE_BYTES} byte code limit`);
  }
  return code;
}

function buildNode(argv: string[]): string {
  return `const { spawnSync } = require('node:child_process');
const os = require('node:os');
const args = ${json(argv)};
const r = spawnSync(args[0], args.slice(1), { stdio: 'inherit' });
if (r.error) {
  console.error('sb test: ' + r.error.message);
  process.exit(r.error.code === 'EACCES' ? 126 : 127);
}
if (r.signal) {
  const n = os.constants.signals[r.signal] || 0;
  process.exit(n ? 128 + n : 1);
}
process.exit(r.status === null ? 1 : r.status);
`;
}

function buildPython(argv: string[]): string {
  return `import subprocess
import sys

args = ${json(argv)}
try:
    r = subprocess.run(args)
except FileNotFoundError as e:
    print("sb test: " + str(e), file=sys.stderr)
    sys.exit(127)
except PermissionError as e:
    print("sb test: " + str(e), file=sys.stderr)
    sys.exit(126)
sys.exit(128 + (-r.returncode) if r.returncode < 0 else r.returncode)
`;
}

function buildBash(argv: string[]): string {
  return `args=( ${argv.map(shellQuote).join(" ")} )
exec "\${args[@]}"
`;
}

function buildRuby(argv: string[]): string {
  return `args = ${json(argv)}
begin
  exec(*args)
rescue Errno::ENOENT => e
  warn "sb test: #{e.message}"
  exit 127
rescue Errno::EACCES => e
  warn "sb test: #{e.message}"
  exit 126
end
`;
}

function buildPhp(argv: string[]): string {
  const encoded = Buffer.from(JSON.stringify(argv), "utf8").toString("base64");
  return `<?php
$encoded = '${encoded}';
$args = json_decode(base64_decode($encoded), true);
$line = implode(' ', array_map('escapeshellarg', $args));
passthru($line, $code);
exit((int)$code);
`;
}

function buildGo(argv: string[]): string {
  const quoted = argv.map((a) => json(a)).join(", ");
  return `package main

import (
	"fmt"
	"os"
	"os/exec"
)

func main() {
	args := []string{${quoted}}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code := ee.ExitCode()
			if code < 0 {
				code = 1
			}
			os.Exit(code)
		}
		fmt.Fprintln(os.Stderr, "sb test: "+err.Error())
		if os.IsPermission(err) {
			os.Exit(126)
		}
		os.Exit(127)
	}
}
`;
}

function buildRust(argv: string[]): string {
  const quoted = argv.map(rustQuote).join(", ");
  return `use std::io::ErrorKind;
use std::process::{exit, Command, Stdio};

fn main() {
    let args: Vec<&str> = vec![${quoted}];
    match Command::new(args[0])
        .args(&args[1..])
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
    {
        Ok(status) => exit(status.code().unwrap_or(1)),
        Err(err) => {
            eprintln!("sb test: {}", err);
            exit(if err.kind() == ErrorKind::PermissionDenied { 126 } else { 127 });
        }
    }
}
`;
}

function buildJava(argv: string[]): string {
  const quoted = argv.map(javaQuote).join(", ");
  return `import java.io.IOException;

public class Main {
    public static void main(String[] args) {
        String[] cmd = new String[]{${quoted}};
        try {
            Process p = new ProcessBuilder(cmd).inheritIO().start();
            System.exit(p.waitFor());
        } catch (IOException e) {
            System.err.println("sb test: " + e.getMessage());
            System.exit(127);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            System.exit(1);
        }
    }
}
`;
}
