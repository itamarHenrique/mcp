import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const gatewayBin = join(root, "dist", "index.js");
const everythingBin = join(
  root,
  "node_modules",
  "@modelcontextprotocol",
  "server-everything",
  "dist",
  "index.js",
);

const port = 3901;
const upstreamUrl = `http://127.0.0.1:${port}/mcp`;

const upstream = spawn(process.execPath, [everythingBin, "streamableHttp"], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
  stdio: ["ignore", "ignore", "pipe"],
});

async function waitForUpstream(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(upstreamUrl, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
      });
      await response.body?.cancel();
      return;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
    }
  }
  throw new Error("upstream HTTP server did not start in time");
}

const tmp = mkdtempSync(join(tmpdir(), "mcp-gateway-smoke-http-"));
const configPath = join(tmp, "config.json");
writeFileSync(
  configPath,
  JSON.stringify(
    {
      connectTimeoutMs: 15000,
      upstreams: {
        "everything-http": { type: "http", url: upstreamUrl },
        disabled: {
          type: "stdio",
          enabled: false,
          command: "definitely-not-a-real-binary-xyz",
        },
      },
    },
    null,
    2,
  ),
);

let gatewayLogs = "";
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [gatewayBin, "--config", configPath],
  env: { ...process.env, MCP_GATEWAY_LOG: "info" },
  stderr: "pipe",
});
transport.stderr?.on("data", (chunk) => {
  gatewayLogs += chunk.toString();
});

const client = new Client({ name: "gateway-smoke-http-test", version: "1.0.0" });

try {
  await waitForUpstream();
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  console.log(`http upstream: ${names.length} tool(s)`);
  assert.ok(names.length > 0, "expected tools from the HTTP upstream");
  assert.ok(
    names.every((name) => name.startsWith("everything-http__")),
    "all tools must come from the HTTP upstream",
  );
  assert.ok(gatewayLogs.includes('connected to "everything-http"'), "HTTP upstream should connect");
  assert.ok(!gatewayLogs.includes('"disabled"'), "disabled upstream must be skipped");

  const echo = await client.callTool({
    name: "everything-http__echo",
    arguments: { message: "hello http upstream" },
  });
  assert.match(JSON.stringify(echo.content), /hello http upstream/);
  console.log("HTTP upstream call OK");

  console.log("SMOKE HTTP OK");
} finally {
  await client.close().catch(() => {});
  upstream.kill();
  rmSync(tmp, { recursive: true, force: true });
}
