// 本机还没有 Obsidian 仓库时，在「文档」里新建一个放设置的文件夹。这里只找位置，文件夹在写入设置时才建。
import { joinFor } from "./common.ts";
import { cachedExec } from "./scan-cache.ts";
import type { Sys } from "./sys.ts";

const DOCUMENTS_PS = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Environment]::GetFolderPath('MyDocuments')";

/** 「文档」文件夹的实际位置，被移到别的盘或 OneDrive 也能找到；没有时为 undefined */
export async function documentsDir(sys: Sys): Promise<string | undefined> {
  if (sys.platform !== "windows") return undefined;
  const res = await cachedExec(sys, "powershell", ["-NoProfile", "-Command", DOCUMENTS_PS], { timeoutMs: 15000 });
  const path = res.stdout.replace(/^\uFEFF/, "").trim();
  return res.exitCode === 0 && /^([A-Z]:|\\\\)/i.test(path) ? path : undefined;
}

/** 新仓库的位置：已有同名的就加编号，不动原来的 */
export async function newVaultPath(sys: Sys, parent: string): Promise<string> {
  for (let n = 1; ; n++) {
    const path = joinFor(sys.platform, parent, `MDFiles${n === 1 ? "" : n}`);
    if (!(await sys.exists(path))) return path;
  }
}
