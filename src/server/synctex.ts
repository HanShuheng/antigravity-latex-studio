import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { buildTexSearchPath, whichInPath } from "./tex_engine.js";

const execFileAsync = promisify(execFile);

export interface ReverseSyncResult {
  ok: boolean;
  file?: string;
  line?: number;
  column?: number;
  error?: string;
}

export interface ForwardSyncBox {
  page: number;
  x: number;
  y: number;
  h: number;
  v: number;
  w: number;
  height: number;
}

export interface ForwardSyncResult {
  ok: boolean;
  page?: number;
  boxes?: ForwardSyncBox[];
  error?: string;
}

export async function synctexReverse(
  pdfPath: string,
  page: number,
  x: number,
  y: number
): Promise<ReverseSyncResult> {
  const absPdf = path.resolve(pdfPath);
  if (!fs.existsSync(absPdf)) {
    return { ok: false, error: `PDF not found: ${absPdf}` };
  }
  const searchPath = buildTexSearchPath();
  const synctexBin = whichInPath("synctex", searchPath);
  if (!synctexBin) {
    return { ok: false, error: "synctex binary not found" };
  }

  try {
    const { stdout } = await execFileAsync(
      synctexBin,
      ["edit", "-o", `${Math.max(1, Math.round(page))}:${x.toFixed(2)}:${y.toFixed(2)}:${absPdf}`],
      { env: { ...process.env, PATH: searchPath }, timeout: 5000 }
    );

    const inputMatch = /^Input:(.+)$/m.exec(stdout);
    const lineMatch = /^Line:(\d+)$/m.exec(stdout);
    const colMatch = /^Column:(-?\d+)$/m.exec(stdout);

    if (!inputMatch || !lineMatch) {
      return { ok: false, error: "No SyncTeX mapping found for this position" };
    }

    const resolvedFile = path.resolve(inputMatch[1].trim());
    const line = parseInt(lineMatch[1], 10);
    const column = colMatch ? parseInt(colMatch[1], 10) : -1;

    return {
      ok: true,
      file: resolvedFile,
      line: line > 0 ? line : 1,
      column: column >= 0 ? column : undefined,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export async function synctexForward(
  pdfPath: string,
  texFile: string,
  line: number,
  column = 1
): Promise<ForwardSyncResult> {
  const absPdf = path.resolve(pdfPath);
  const absTex = path.resolve(texFile);
  if (!fs.existsSync(absPdf)) {
    return { ok: false, error: `PDF not found: ${absPdf}` };
  }
  const searchPath = buildTexSearchPath();
  const synctexBin = whichInPath("synctex", searchPath);
  if (!synctexBin) {
    return { ok: false, error: "synctex binary not found" };
  }

  try {
    const { stdout } = await execFileAsync(
      synctexBin,
      ["view", "-i", `${Math.max(1, Math.round(line))}:${Math.max(1, Math.round(column))}:${absTex}`, "-o", absPdf],
      { env: { ...process.env, PATH: searchPath }, timeout: 5000 }
    );

    const boxes: ForwardSyncBox[] = [];
    const blocks = stdout.split(/^Output:/m).slice(1);
    for (const block of blocks) {
      const pageM = /^Page:(\d+)$/m.exec(block);
      const xM = /^x:([-\d.]+)$/m.exec(block);
      const yM = /^y:([-\d.]+)$/m.exec(block);
      const hM = /^h:([-\d.]+)$/m.exec(block);
      const vM = /^v:([-\d.]+)$/m.exec(block);
      const wM = /^W:([-\d.]+)$/m.exec(block);
      const htM = /^H:([-\d.]+)$/m.exec(block);
      if (pageM && hM && vM && wM && htM) {
        boxes.push({
          page: parseInt(pageM[1], 10),
          x: xM ? parseFloat(xM[1]) : parseFloat(hM[1]),
          y: yM ? parseFloat(yM[1]) : parseFloat(vM[1]),
          h: parseFloat(hM[1]),
          v: parseFloat(vM[1]),
          w: parseFloat(wM[1]),
          height: parseFloat(htM[1]),
        });
      }
    }

    if (boxes.length === 0) {
      return { ok: false, error: "No forward SyncTeX position found" };
    }

    return {
      ok: true,
      page: boxes[0].page,
      boxes: boxes.slice(0, 12),
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}
