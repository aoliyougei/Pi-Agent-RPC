import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { promisify } from "util";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function getContentDisposition(fileName: string, inline: boolean): string {
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_") || "session.html";
  const disposition = inline ? "inline" : "attachment";
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeHeaderValue(fileName)}`;
}

export async function exportSessionHtml(filePath: string, inline: boolean): Promise<{ html: string; headers: Record<string, string> }> {
  const tempDir = join(tmpdir(), "pi-web-export");
  mkdirSync(tempDir, { recursive: true });
  const fileName = `pi-session-${basename(filePath, ".jsonl")}.html`;
  const outputPath = join(tempDir, `${randomUUID()}.html`);
  try {
    // Pi 1.11 traverses the export tree iteratively; no template patch is needed.
    const cliPath = join(getPackageDir(), "dist", "cli.js");
    await execFileAsync(process.execPath, [cliPath, "--export", filePath, outputPath], {
      timeout: 30_000,
      env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
      maxBuffer: 1024 * 1024,
    });
    return {
      html: readFileSync(outputPath, "utf8"),
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": getContentDisposition(fileName, inline),
        "cache-control": "no-cache",
        "content-security-policy": "frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    };
  } finally {
    rmSync(outputPath, { force: true });
  }
}
