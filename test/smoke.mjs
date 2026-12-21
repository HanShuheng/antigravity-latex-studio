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
  assert.ok(byName.has("latex_get_translation_tasks"), "latex_get_translation_tasks missing");
  assert.ok(byName.has("latex_save_translations"), "latex_save_translations missing");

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
    "app_get_translations",
    "app_set_translation_prefs",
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

  // 10. Verify token-saving content-hash translation roundtrip (unchanged=0, edited=stale_only 1)
  const tempTexDir = fs.mkdtempSync(path.join(os.tmpdir(), "latex-studio-trans-"));
  try {
    const tempTex = path.join(tempTexDir, "paper.tex");
    fs.writeFileSync(
      tempTex,
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "First paragraph explains node-to-set disjoint paths on half hypercubes clearly.",
        "",
        "Second paragraph summarizes experimental latency and memory savings cleanly.",
        "\\end{document}",
      ].join("\n"),
      "utf8"
    );

    const t1 = await rpc("tools/call", {
      name: "latex_get_translation_tasks",
      arguments: { tex_file: tempTex, target_language: "简体中文", scope: "all" },
    });
    assert.equal(t1.structuredContent?.tasks?.length, 2, "Expected 2 initial paragraph tasks");

    const saved = await rpc("tools/call", {
      name: "latex_save_translations",
      arguments: {
        tex_file: tempTex,
        target_language: "简体中文",
        items: [
          { hash: t1.structuredContent.tasks[0].hash, translation: "第一段解释半超立方体上的节点到集合不相交路径。" },
          { hash: t1.structuredContent.tasks[1].hash, translation: "第二段总结实验中的时延与内存节省。" },
        ],
      },
    });
    assert.equal(saved.structuredContent?.totalSynced, 2);

    const t2 = await rpc("tools/call", {
      name: "latex_get_translation_tasks",
      arguments: { tex_file: tempTex, target_language: "简体中文", scope: "all" },
    });
    assert.equal(t2.structuredContent?.tasks?.length, 0, "Unchanged cached paragraphs must return 0 tasks");
    assert.equal(t2.structuredContent?.cachedUnchangedSkipped, 2);

    // Edit ONLY paragraph 2 (and add a comment to paragraph 1, which must NOT invalidate paragraph 1!)
    fs.writeFileSync(
      tempTex,
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "First paragraph explains node-to-set disjoint paths on half hypercubes clearly. % harmless comment",
        "",
        "Second paragraph summarizes updated experimental speedups and memory savings.",
        "\\end{document}",
      ].join("\n"),
      "utf8"
    );

    const t3 = await rpc("tools/call", {
      name: "latex_get_translation_tasks",
      arguments: { tex_file: tempTex, target_language: "简体中文", scope: "stale_only" },
    });
    assert.equal(t3.structuredContent?.tasks?.length, 1, "Only the modified paragraph should be returned as stale");
    assert.equal(t3.structuredContent?.tasks?.[0]?.status, "stale");
    assert.equal(t3.structuredContent?.cachedUnchangedSkipped, 1);

    const pollAfter = await rpc("tools/call", {
      name: "app_poll_state",
      arguments: { root_file: tempTex, active_file: tempTex },
    });
    assert.equal(
      pollAfter.structuredContent?.translationRevision,
      saved.structuredContent?.revision,
      "app_poll_state translationRevision must match saved store revision exactly"
    );

    // 11. Verify content-fingerprint diffing: delete, insert, minor edit, and heavy rewrite
    const p1 = "Alpha network routing establishes disjoint paths across hypercube clusters efficiently.";
    const p2 = "Beta theoretical theorem guarantees strict linear hop lengths under arbitrary failures.";
    const p3 = "Gamma experimental benchmark evaluates memory footprints across scaling dimensions.";
    fs.writeFileSync(
      tempTex,
      ["\\documentclass{article}", "\\begin{document}", p1, "", p2, "", p3, "\\end{document}"].join("\n"),
      "utf8"
    );
    const init3 = await rpc("tools/call", {
      name: "latex_get_translation_tasks",
      arguments: { tex_file: tempTex, target_language: "简体中文", scope: "all", limit: 30 },
    });
    assert.equal(init3.structuredContent?.tasks?.length, 3);
    await rpc("tools/call", {
      name: "latex_save_translations",
      arguments: {
        tex_file: tempTex,
        target_language: "简体中文",
        items: [
          { hash: init3.structuredContent.tasks[0].hash, translation: "甲段译文" },
          { hash: init3.structuredContent.tasks[1].hash, translation: "乙段译文" },
          { hash: init3.structuredContent.tasks[2].hash, translation: "丙段译文" },
        ],
      },
    });

    // 11a: Pure delete of P2 -> 0 stale, 2 synced
    fs.writeFileSync(
      tempTex,
      ["\\documentclass{article}", "\\begin{document}", p1, "", p3, "\\end{document}"].join("\n"),
      "utf8"
    );
    const afterDel = await rpc("tools/call", {
      name: "app_get_translations",
      arguments: { root_file: tempTex },
    });
    assert.equal(afterDel.structuredContent?.summary?.synced, 2);
    assert.equal(afterDel.structuredContent?.summary?.stale, 0);
    assert.equal(afterDel.structuredContent?.summary?.missing, 0);

    // 11b: Insert brand new P_new after deleting P2 -> verify pure insert is missing or rewritten only when old snapshot vanished
    const afterDelSave = await rpc("tools/call", {
      name: "latex_save_translations",
      arguments: { tex_file: tempTex, target_language: "简体中文", items: [] },
    });
    assert.equal(afterDelSave.structuredContent?.remainingStale, 0);
    const pNew = "Delta brand new conclusion summarizes future distributed scheduling challenges.";
    fs.writeFileSync(
      tempTex,
      ["\\documentclass{article}", "\\begin{document}", p1, "", pNew, "", p3, "\\end{document}"].join("\n"),
      "utf8"
    );
    const afterIns = await rpc("tools/call", {
      name: "app_get_translations",
      arguments: { root_file: tempTex },
    });
    assert.equal(afterIns.structuredContent?.summary?.synced, 2, "P1 and P3 must stay synced after insert");
    assert.equal(afterIns.structuredContent?.summary?.stale, 0, "Pure insert must NOT be misclassified as stale");
    assert.equal(afterIns.structuredContent?.summary?.missing, 1);

    // 11c: Minor edit P1 (should retain old P1 translation as edited) + heavy rewrite P3 (should hide old P3 text as rewritten)
    const p1Minor = "Alpha network routing establishes disjoint paths across hypercube clusters rapidly and efficiently.";
    const p3Rewrite = "Zeta completely unrelated paragraph discussing optical lasers photonics and semiconductor wafers.";
    fs.writeFileSync(
      tempTex,
      ["\\documentclass{article}", "\\begin{document}", p1Minor, "", pNew, "", p3Rewrite, "\\end{document}"].join("\n"),
      "utf8"
    );
    const afterMix = await rpc("tools/call", {
      name: "app_get_translations",
      arguments: { root_file: tempTex },
    });
    const mixBlocks = afterMix.structuredContent?.blocks;
    assert.equal(mixBlocks[0].status, "stale");
    assert.equal(mixBlocks[0].staleReason, "edited");
    assert.equal(mixBlocks[0].translation, "甲段译文", "Minor edit must retain matching old translation");
    assert.equal(mixBlocks[1].status, "missing", "Inserted paragraph stays missing");
    assert.equal(mixBlocks[2].status, "stale");
    assert.equal(mixBlocks[2].staleReason, "rewritten");
    assert.equal(mixBlocks[2].translation, null, "Heavy rewrite must hide unrelated old translation");

    const staleOnly = await rpc("tools/call", {
      name: "latex_get_translation_tasks",
      arguments: { tex_file: tempTex, target_language: "简体中文", scope: "stale_only" },
    });
    assert.equal(staleOnly.structuredContent?.tasks?.length, 2, "stale_only must return P1' and P3' only");
  } finally {
    fs.rmSync(tempTexDir, { recursive: true, force: true });
  }

  console.log("Smoke test passed:", {
    htmlBytes: htmlItem.text.length,
    toolCount: toolsList.tools.length,
    doctorStatus: doc.structuredContent.status,
  });
} finally {
  child.kill();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
