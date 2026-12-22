// kitport 自己的记录：~/.kitport/state.json。只记上次使用的清单地址，不含凭据。
import { joinFor } from "./common.ts";
import type { Sys } from "./sys.ts";

function statePath(sys: Sys): string {
  return joinFor(sys.platform, sys.homeDir, ".kitport", "state.json");
}

/** 上次成功使用的清单地址（本地清单是绝对路径）；没有记录或记录损坏时返回 undefined */
export async function readLastManifest(sys: Sys): Promise<string | undefined> {
  try {
    const data = JSON.parse(await sys.readFile(statePath(sys))) as { lastManifest?: unknown };
    return typeof data?.lastManifest === "string" && data.lastManifest !== "" ? data.lastManifest : undefined;
  } catch {
    return undefined;
  }
}

/** 记住这次的清单地址；写不进去不影响命令本身 */
export async function saveLastManifest(sys: Sys, ref: string): Promise<void> {
  try {
    await sys.writeFile(statePath(sys), JSON.stringify({ lastManifest: ref }, null, 2) + "\n");
  } catch {
    // 下次需要重新输入地址而已
  }
}
