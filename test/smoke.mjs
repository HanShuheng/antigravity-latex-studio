import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverEntry = path.join(repoRoot, "dist", "server.mjs");
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "latex-studio-smoke-data-"));

assert.ok(fs.existsSync(serverEntry), `Missing built server at ${serverEntry}. Run "npm run build" first.`);

const child = spawn(process.execPath, [serverEntry, `--data-dir=${tempDataDir}`], {
  cwd: repoRoot,
  stdio: ["pipe", "pipe", "pipe"],
});

let stderrBuf = "";
child.stderr.on("data", (chunk) => {
  stderrBuf += chunk.toString("utf8");
});

let stdoutBuf = "";
const pending = new Map();
child.stdout.on("data", (chunk) => {
  stdoutBuf += chunk.toString("utf8");
  let idx;
  while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
    const line = stdoutBuf.slice(0, idx).trim();
    stdoutBuf = stdoutBuf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});

let nextId = 1;
function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout waiting for ${method}. stderr=${stderrBuf}`));
    }, 20000);
    pending.set(id, {
      resolve: (msg) => {
        clearTimeout(timer);
        if (msg.error) {
          reject(new Error(`RPC error on ${method}: ${JSON.stringify(msg.error)}`));
        } else {
          resolve(msg.result);
        }
      },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  // 1. Initialize handshake
  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "ci-smoke", version: "1.0.0" },
  });
  assert.equal(init.serverInfo.name, "latex-studio");
  assert.ok(init.capabilities.tools, "Server must advertise tools capability");
  assert.ok(init.capabilities.resources, "Server must advertise resources capability");

  // 2. Verify MCP App UI resource registration and payload
  const resList = await rpc("resources/list");
  const uiRes = resList.resources.find((r) => r.uri === "ui://latex-studio/app.html");
  assert.ok(uiRes, "resources/list must include ui://latex-studio/app.html");
  assert.equal(uiRes.mimeType, "text/html;profile=mcp-app");

  const resRead = await rpc("resources/read", { uri: "ui://latex-studio/app.html" });
  const htmlItem = resRead.contents?.[0];
  assert.ok(htmlItem, "resources/read returned empty contents");
  assert.equal(htmlItem.mimeType, "text/html;profile=mcp-app");
  assert.ok(htmlItem.text.includes('<div id="app"'), "HTML bundle must contain #app root");
  assert.ok(htmlItem.text.length < 10 * 1024 * 1024, "HTML bundle must remain under 10 MiB");

  // 3. Verify tools/list & visibility metadata
  const toolsList = await rpc("tools/list");
  const byName = new Map(toolsList.tools.map((t) => [t.name, t]));

  const openTool = byName.get("open_latex_studio");
  assert.ok(openTool, "open_latex_studio missing");
  assert.equal(openTool._meta?.ui?.resourceUri, "ui://latex-studio/app.html");
  assert.ok(
    openTool._meta?.["com.google.antigravity/ui"]?.entrypoints?.some((e) => e.type === "aux_pane"),
    "open_latex_studio must expose aux_pane entrypoint"
  );

  assert.ok(byName.has("latex_compile"), "latex_compile missing");
  assert.ok(byName.has("latex_doctor"), "latex_doctor missing");

  const expectedAppOnly = [
    "app_read_file",
    "app_write_file",
    "app_compile",
    "app_get_pdf",
    "app_synctex_reverse",
    "app_synctex_forward",
    "app_poll_state",
    "app_open_project",
    "app_get_tree",
    "app_save_quotes",
  ];
  for (const name of expectedAppOnly) {
    const tool = byName.get(name);
    assert.ok(tool, `App-only tool ${name} missing`);
    assert.deepEqual(tool._meta?.ui?.visibility, ["app"], `${name} must have visibility: ["app"]`);
  }

  // 4. Verify latex_doctor runs cleanly even without TeX installed (CI)
  const doc = await rpc("tools/call", {
    name: "latex_doctor",
    arguments: { smoke_test: false },
  });
  assert.ok(["ready", "partial", "missing"].includes(doc.structuredContent?.status));

  // 5. Verify open_latex_studio accepts empty args {} (entrypoint launch contract)
  const opened = await rpc("tools/call", {
    name: "open_latex_studio",
    arguments: {},
  });
  assert.ok(Array.isArray(opened.content) && opened.content.length > 0);
  assert.ok(opened.structuredContent && typeof opened.structuredContent === "object");

  // 6. Verify open_latex_studio accepts a directory path and returns workspaceTree
  const dirOpened = await rpc("tools/call", {
    name: "open_latex_studio",
    arguments: { tex_file: repoRoot, compile: false },
  });
  assert.equal(dirOpened.structuredContent?.workspaceDir, repoRoot);
  assert.equal(dirOpened.structuredContent?.workspaceTree?.type, "dir");

  // 7. Verify app_get_tree returns all files when include_all: true
  const allTree = await rpc("tools/call", {
    name: "app_get_tree",
    arguments: { workspace_dir: repoRoot, include_all: true },
  });
  assert.equal(allTree.structuredContent?.workspaceTree?.type, "dir");
  assert.ok(
    allTree.structuredContent?.workspaceTree?.children?.some((n) => n.name === ".gitignore"),
    "app_get_tree(include_all: true) should include dotfiles like .gitignore"
  );

  // 8. Verify app_poll_state returns clean stat metadata without error
  const poll = await rpc("tools/call", {
    name: "app_poll_state",
    arguments: {
      root_file: path.join(repoRoot, "package.json"),
      active_file: path.join(repoRoot, "package.json"),
    },
  });
  assert.ok(typeof poll.structuredContent?.activeFileMtimeMs === "number", "app_poll_state should return activeFileMtimeMs");
  assert.equal(poll.structuredContent?.pdfExists, false);

  // 9. Verify app_save_quotes accepts Codex-style inline comment metadata (rects, status, sentAt)
  const saveRes = await rpc("tools/call", {
    name: "app_save_quotes",
    arguments: {
      root_file: path.join(repoRoot, "package.json"),
      quotes: [
        {
          id: "c-smoke-1",
          source: "pdf",
          file: path.join(repoRoot, "package.json"),
          relFile: "package.json",
          startLine: 1,
          endLine: 2,
          page: 1,
          rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }],
          selectedText: "smoke test snippet",
          comment: "tighten wording",
          status: "sent",
          createdAt: 1700000000000,
          sentAt: 1700000001000,
        },
      ],
    },
  });
  assert.equal(saveRes.structuredContent?.count, 1, "app_save_quotes should persist extended comment record");

  console.log("Smoke test passed:", {
    htmlBytes: htmlItem.text.length,
    toolCount: toolsList.tools.length,
    doctorStatus: doc.structuredContent.status,
  });
} finally {
  child.kill();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
