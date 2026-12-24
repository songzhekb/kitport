// kp uninstall：删除 kp 本身。装过的软件、mise 和它的 PATH、软件设置、用户的清单都不动。
import { backupStamp, joinFor } from "./common.ts";
import { removeKpFromPath } from "./deps.ts";
import { isKitBackup } from "./kit-file.ts";
import type { Sys } from "./sys.ts";

/** ~/.kitport 里 kp 自己建的；别的东西可能是用户放的，不删 */
const OWN_DIRS = ["bin", "lib", "logs", "runtime"];
/** 用 KITPORT_HOME 装到别处时，那里可能还有别的工具：只删这几个文件 */
const OWN_FILES = [["bin", "kp.cmd"], ["bin", "kp"], ["lib", "kp.js"], ["runtime", "bun.exe"], ["runtime", "bun"]];
const OWN_FILE = /^(?:state|synced-kit|synced-settings|init-draft(?:-[a-z]+)?)\.(?:json|yaml)(?:\.tmp)?$/;

export interface UninstallResult {
  /** 没有卸载成的原因；这时 kp 还能用 */
  error?: string;
  /** 没删掉、或不是 kp 建的，还留着的文件夹 */
  left?: string;
}

/** home 是安装目录，见 locateInstall */
export async function uninstallKp(sys: Sys, home: string, now?: Date): Promise<UninstallResult> {
  const join = (...parts: string[]) => joinFor(sys.platform, ...parts);
  const own = join(sys.homeDir, ".kitport");
  // PATH 改不了就停下：文件还在，kp 还能用
  const path = await removeKpFromPath(sys, join(home, "bin"), join(own, "backups"), backupStamp(now));
  if (path.error) return { error: path.error };

  // 正在运行的 bun.exe 不能删，但可以移走；退出后再删
  const runtime = join(home, "runtime", "bun.exe");
  if (sys.platform === "windows" && (await sys.exists(runtime))) {
    const moved = join(sys.tempDir, `kitport-uninstall-${Date.now()}.exe`);
    try {
      await sys.renameFile(runtime, moved);
      sys.removeAfterExit(moved);
    } catch {
      // 临时文件夹在别的盘时移不过去：下面删不掉，会告诉用户
    }
  }

  const isEmpty = async (dir: string) => (await sys.readDir(dir).catch(() => [""])).length === 0;
  const left: string[] = [];
  if (join(home).toLowerCase() !== own.toLowerCase()) {
    for (const parts of OWN_FILES) await sys.removeFile(join(home, ...parts)).catch(() => {});
    for (const dir of [join(home, "bin"), join(home, "lib"), join(home, "runtime"), home]) if ((await sys.exists(dir)) && (await isEmpty(dir))) await sys.removeDir(dir).catch(() => {});
    // 别的文件本来就不是 kp 的，不用提；自己的没删掉才说
    for (const parts of OWN_FILES) if (await sys.exists(join(home, ...parts))) left.push(join(home, ...parts));
  }

  // 记录都在用户文件夹里，不管 kp 装在哪
  if (await sys.exists(own)) {
    // 软件设置的备份（.reg）和清单的备份是用户的内容，留着；PATH 的旧备份不用了
    const backups = join(own, "backups");
    for (const name of await sys.readDir(backups).catch(() => [])) if (!/\.reg$/i.test(name) && !isKitBackup(name)) await sys.removeFile(join(backups, name)).catch(() => {});
    if ((await sys.exists(backups)) && (await isEmpty(backups))) await sys.removeDir(backups).catch(() => {});
    for (const name of await sys.readDir(own).catch(() => [])) {
      if (OWN_DIRS.includes(name)) await sys.removeDir(join(own, name)).catch(() => {});
      else if (OWN_FILE.test(name)) await sys.removeFile(join(own, name)).catch(() => {});
    }
    if (await isEmpty(own)) await sys.removeDir(own).catch(() => left.push(own));
    else if (await sys.exists(own)) left.push(own);
  }
  return left.length > 0 ? { left: left.join("、") } : {};
}
