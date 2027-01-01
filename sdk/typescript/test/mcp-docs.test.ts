import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

test("docs/mcp.md contains valid client config JSON snippets with placeholders", () => {
  const docsPath = path.resolve(process.cwd(), "../../docs/mcp.md");
  const text = fs.readFileSync(docsPath, "utf8");
  const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]);
  assert.ok(blocks.length >= 5, `expected client configs, found ${blocks.length}`);
  let sawServers = 0;
  let sawMcpServers = 0;
  for (const block of blocks) {
    const parsed = JSON.parse(block) as Record<string, any>;
    if (parsed.mcpServers) {
      sawMcpServers += 1;
      const sandbox = parsed.mcpServers.sandbox;
      assert.ok(sandbox, "missing sandbox entry");
      assert.equal(sandbox.command, "npx");
      assert.ok(Array.isArray(sandbox.args));
      assert.ok(sandbox.args.includes("mcp"));
      assert.ok(sandbox.args.some((arg: string) => arg.includes("<version>")));
      const joined = sandbox.args.join(" ");
      assert.ok(!joined.includes("sk-"), "no real-looking token in args");
    }
    if (parsed.servers) {
      sawServers += 1;
      assert.equal(parsed.servers.sandbox.type, "stdio");
      assert.ok(parsed.servers.sandbox.args.some((arg: string) => arg.includes("<version>")));
    }
  }
  assert.ok(sawMcpServers >= 3);
  assert.ok(sawServers >= 1);
  assert.match(text, /--read-only/);
  assert.match(text, /--allow-volume/);
  assert.match(text, /--allow-network/);
  assert.match(text, /--auto-start-idle-ttl/);
  assert.match(text, /Writable volume warning/);
  assert.match(text, /SANDBOX_ENGINE_TOKEN/);
});
