import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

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

const tmp = mkdtempSync(join(tmpdir(), "hubmcp-smoke-"));
const configPath = join(tmp, "config.json");
writeFileSync(
  configPath,
  JSON.stringify(
    {
      callTimeoutMs: 30000,
      upstreams: {
        everything: {
          type: "stdio",
          command: process.execPath,
          args: [everythingBin, "stdio"],
          includeTools: ["echo", "get-sum", "get-env", "trigger-list-changed"],
          excludeTools: ["get-env"],
        },
        broken: {
          type: "stdio",
          command: process.execPath,
          args: [join(tmp, "does-not-exist.js")],
        },
      },
    },
    null,
    2,
  ),
);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [gatewayBin, "--config", configPath],
  env: { ...process.env, HUBMCP_LOG: "info" },
  stderr: "inherit",
});

const client = new Client({ name: "gateway-smoke-test", version: "1.0.0" });

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  console.log(`listed ${names.length} tool(s): ${names.join(", ")}`);
  assert.deepEqual(
    names,
    ["everything__echo", "everything__get-sum", "everything__trigger-list-changed"],
    "includeTools/excludeTools should filter and namespace upstream tools",
  );

  const echo = await client.callTool({
    name: "everything__echo",
    arguments: { message: "hello gateway" },
  });
  console.log("echo result:", JSON.stringify(echo.content));
  assert.equal(echo.isError, undefined);
  assert.match(JSON.stringify(echo.content), /hello gateway/);

  const sum = await client.callTool({ name: "everything__get-sum", arguments: { a: 2, b: 40 } });
  console.log("sum result:", JSON.stringify(sum.content));
  assert.match(JSON.stringify(sum.content), /42/);

  let unknownFailed = false;
  try {
    await client.callTool({ name: "nope__missing", arguments: {} });
  } catch (error) {
    unknownFailed = true;
    console.log("unknown tool error:", error.message);
  }
  assert.ok(unknownFailed, "unknown tool should be rejected");

  let resolveListChanged;
  const listChanged = new Promise((resolve) => {
    resolveListChanged = resolve;
  });
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolveListChanged());
  await client.callTool({
    name: "everything__trigger-list-changed",
    arguments: { list: "tools" },
  });
  const notified = await Promise.race([
    listChanged.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  assert.ok(notified, "expected tools/list_changed to be forwarded from the upstream");
  console.log("tools/list_changed forwarded");

  console.log("SMOKE OK");
} finally {
  await client.close().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
