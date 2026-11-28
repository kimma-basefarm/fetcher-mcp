#!/usr/bin/env node
/**
 * Smoke test for stateless streamable-HTTP mode.
 *
 * Verifies:
 *  1. initialize works and NO Mcp-Session-Id header is returned
 *  2. tools/list works with a stale Mcp-Session-Id header (session-mode
 *     clients must keep working against a stateless server)
 *  3. two concurrent tool-call flows work on the same instance (#39)
 *  4. GET /mcp is rejected with 405
 *  5. /sse is rejected with 404
 *
 * Usage: node test/stateless.smoke.mjs [port]
 */
import { spawn } from "node:child_process";
import { once } from "node:events";

const PORT = Number(process.argv[2] || 3123);
const BASE = `http://127.0.0.1:${PORT}`;

function rpc(id, method, params) {
  return { jsonrpc: "2.0", id, method, params };
}

async function post(path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const sessionId = res.headers.get("mcp-session-id");
  const text = await res.text();
  // Response may be JSON or an SSE stream wrapping the JSON-RPC message
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    const dataLine = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6));
    json = JSON.parse(dataLine[dataLine.length - 1]);
  }
  return { status: res.status, sessionId, json };
}

let failures = 0;
function check(name, cond, extra = "") {
  if (cond) {
    console.log(`  ok   - ${name}`);
  } else {
    failures++;
    console.error(`  FAIL - ${name} ${extra}`);
  }
}

// 1. Start the server in stateless mode
const proc = spawn("node", ["build/index.js", "--transport=http", `--port=${PORT}`, "--host=127.0.0.1", "--stateless"], {
  stdio: ["ignore", "pipe", "pipe"],
});
proc.stdout.on("data", (d) => process.stdout.write(`[srv] ${d}`));
proc.stderr.on("data", (d) => process.stderr.write(`[srv] ${d}`));
proc.on("exit", (code) => {
  if (code && code !== 0) {
    console.error(`server exited with code ${code}`);
    process.exit(1);
  }
});

// Wait for the HTTP server to accept connections
let up = false;
for (let i = 0; i < 50 && !up; i++) {
  try {
    const res = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(5_000) });
    up = res.status === 200;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}
if (!up) {
  console.error("server did not come up");
  process.exit(1);
}

try {
  // 2. Initialize: no session ID must be issued
  const init = await post("/mcp", rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0.0.0" },
  }));
  check("initialize returns 200", init.status === 200, `status=${init.status}`);
  check("no Mcp-Session-Id returned", !init.sessionId, `got ${init.sessionId}`);
  check("initialize result has serverInfo", !!init.json?.result?.serverInfo);

  // 3. Stale session header must be tolerated
  const stale = await post(
    "/mcp",
    rpc(2, "tools/list", {}),
    { "Mcp-Session-Id": "00000000-0000-0000-0000-000000000000" }
  );
  check("tools/list with stale session header works", stale.status === 200, `status=${stale.status} body=${JSON.stringify(stale.json).slice(0, 200)}`);
  check("tools/list includes fetch_url", JSON.stringify(stale.json).includes("fetch_url"));

  // 4. Two concurrent clients issuing tool calls (#39 regression)
  const call = (id) =>
    post("/mcp", rpc(id, "tools/call", {
      name: "fetch_url",
      arguments: { url: "https://example.com/", extractContent: false, maxLength: 500 },
    })).catch((err) => ({ status: 0, json: { error: { message: String(err) } } }));
  const [c1, c2] = await Promise.all([call(3), call(4)]);
  check("concurrent call #1 succeeded", c1.status === 200 && !c1.json?.error, JSON.stringify(c1.json).slice(0, 200));
  check("concurrent call #2 succeeded", c2.status === 200 && !c2.json?.error, JSON.stringify(c2.json).slice(0, 200));
  check("call #1 returned page content", (JSON.stringify(c1.json) || "").includes("Example Domain"));

  // 5. GET /mcp rejected with 405
  const getRes = await fetch(`${BASE}/mcp`, { headers: { Accept: "text/event-stream" }, signal: AbortSignal.timeout(10_000) });
  check("GET /mcp returns 405", getRes.status === 405, `status=${getRes.status}`);

  // 6. /sse rejected with 404
  const sseRes = await fetch(`${BASE}/sse`, { signal: AbortSignal.timeout(10_000) });
  check("GET /sse returns 404", sseRes.status === 404, `status=${sseRes.status}`);

  // 7. DELETE /mcp rejected with 405
  const delRes = await fetch(`${BASE}/mcp`, { method: "DELETE", signal: AbortSignal.timeout(10_000) });
  check("DELETE /mcp returns 405", delRes.status === 405, `status=${delRes.status}`);
} finally {
  proc.kill("SIGTERM");
  await once(proc, "exit").catch(() => {});
}

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nall smoke checks passed");
