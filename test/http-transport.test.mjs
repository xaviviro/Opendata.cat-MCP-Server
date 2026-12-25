import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENTRYPOINT = resolve(__dirname, "../dist/index.js");

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

function startHttpServer(port) {
  return new Promise((resolveProc, reject) => {
    const proc = spawn(process.execPath, [ENTRYPOINT, "--http"], {
      env: { ...process.env, MCP_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`HTTP server did not start in time. stdout=${stdout} stderr=${stderr}`));
    }, 5000);

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes("MCP HTTP server running on port")) {
        clearTimeout(timer);
        resolveProc(proc);
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`HTTP server exited early with code ${code}. stderr=${stderr}`));
    });
  });
}

function parseSseJson(text) {
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  assert.ok(dataLines.length > 0, `Expected SSE data line in response: ${text}`);
  return JSON.parse(dataLines[0]);
}

describe("MCP Streamable HTTP transport (--http)", () => {
  let port;
  let serverProc;
  let baseUrl;

  before(async () => {
    port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    serverProc = await startHttpServer(port);
  });

  after(() => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill("SIGTERM");
    }
  });

  it("handles multiple sequential JSON-RPC POST requests without HTTP 500", async () => {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    const initResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "http-test", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initResp.status, 200);
    const initPayload = parseSseJson(await initResp.text());
    assert.equal(initPayload.result.serverInfo.name, "opendata-cat");

    const toolsResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(toolsResp.status, 200);
    const toolsPayload = parseSseJson(await toolsResp.text());
    const toolNames = toolsPayload.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("search_datasets"));
    assert.ok(toolNames.includes("query_dataset"));

    const resResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/list",
        params: {},
      }),
    });
    assert.equal(resResp.status, 200);
    const resPayload = parseSseJson(await resResp.text());
    assert.ok(resPayload.result.resources.length > 0);
  });

  it("supports a full MCP SDK StreamableHTTPClientTransport session", async () => {
    const client = new Client({ name: "sdk-http-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));

    try {
      await client.connect(transport);

      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "search_datasets"));

      const { prompts } = await client.listPrompts();
      assert.ok(prompts.some((p) => p.name === "estat_embassaments"));

      const prompt = await client.getPrompt({ name: "estat_embassaments" });
      assert.ok(prompt.messages.length > 0);

      const { resources } = await client.listResources();
      assert.ok(resources.some((r) => r.uri === "skill://consulta-dades-obertes/SKILL.md"));

      const skill = await client.readResource({
        uri: "skill://consulta-dades-obertes/SKILL.md",
      });
      assert.equal(skill.contents.length, 1);
      assert.ok(skill.contents[0].text.length > 0);
    } finally {
      await client.close();
    }
  });

  it("handles concurrent independent MCP clients without cross-client errors", async () => {
    const clientA = new Client({ name: "client-a", version: "1.0.0" });
    const clientB = new Client({ name: "client-b", version: "1.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const transportB = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));

    try {
      await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);
      const [toolsA, toolsB, resourcesA, promptsB] = await Promise.all([
        clientA.listTools(),
        clientB.listTools(),
        clientA.listResources(),
        clientB.listPrompts(),
      ]);

      assert.ok(toolsA.tools.length >= 8);
      assert.equal(toolsA.tools.length, toolsB.tools.length);
      assert.ok(resourcesA.resources.length > 0);
      assert.ok(promptsB.prompts.length > 0);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it("serves /health, CORS preflight, 405 on GET/DELETE /mcp, and 404 on unknown routes", async () => {
    const healthResp = await fetch(`${baseUrl}/health`);
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json();
    assert.equal(health.status, "ok");
    assert.equal(health.name, "opendata-cat");

    const optionsResp = await fetch(`${baseUrl}/mcp`, { method: "OPTIONS" });
    assert.equal(optionsResp.status, 204);
    const allowHeaders = (optionsResp.headers.get("access-control-allow-headers") || "").toLowerCase();
    assert.ok(allowHeaders.includes("mcp-session-id"));
    assert.ok(allowHeaders.includes("mcp-protocol-version"));

    const getMcp = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
    });
    assert.equal(getMcp.status, 405);

    const deleteMcp = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
    assert.equal(deleteMcp.status, 405);

    const malformed = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: "{not-json",
    });
    assert.equal(malformed.status, 400);

    const notFound = await fetch(`${baseUrl}/unknown`);
    assert.equal(notFound.status, 404);
  });
});

describe("MCP stdio transport (default)", () => {
  it("lists tools, prompts, and resources over stdio", async () => {
    const client = new Client({ name: "sdk-stdio-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRYPOINT],
    });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "search_datasets"));
      const { prompts } = await client.listPrompts();
      assert.ok(prompts.some((p) => p.name === "estat_embassaments"));
      const { resources } = await client.listResources();
      assert.ok(resources.some((r) => r.uri === "skill://consulta-dades-obertes/SKILL.md"));
    } finally {
      await client.close();
    }
  });
});
