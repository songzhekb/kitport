// kp uninstall：删除 kp 本身。
import { locateInstall, readInstalled, uninstallKp, type Sys } from "@kitport/core";
import { canAsk, CANCELLED, cancelledLook, chooseOne, confirm, withBusy, type CliIO } from "./io.ts";
import { removeApps } from "./reset-cmd.ts";

/** 删除 kp 本身；可以连同它装的软件一起删 */
export async function handleUninstall(args: string[], sys: Sys, io: CliIO, scriptPath: string): Promise<number> {
  const yes = args.includes("--yes") || args.includes("-y");
  if (args.some((a) => a !== "--yes" && a !== "-y")) {
    const help = args.some((a) => a === "-h" || a === "--help");
    (help ? io.out : io.err)("用法：kp uninstall [--yes]\n卸载 kp。--yes 不提问，装过的软件都保留。");
    return help ? 0 : 1;
  }
  const home = await locateInstall(sys, scriptPath);
  if (!home) {
    io.err("✗ 这个 kp 不是用安装命令装的，请直接删除它的文件。");
    return 1;
  }
  if (!yes) {
    if (!canAsk("kp uninstall", io)) return 1;
    const count = (await readInstalled(sys)).filter((r) => r.kind === "package" || r.kind === "runtime" || r.kind === "tool").length;
    if (count === 0) {
      if (!(await confirm("卸载 kp？[Y/n] ", io))) {
        io.out(CANCELLED, cancelledLook(CANCELLED));
        return 0;
      }
    } else {
      const rows = [
        { name: "只卸载 kp", detail: "装过的软件和开发环境可以照常使用", apps: false },
        { name: "连同 kp 装的软件", detail: `有 ${count} 项，下一步选择删除哪些`, apps: true },
      ];
      const row = await chooseOne("卸载 kp", rows, rows[0]!, "下一步", io);
      if (!row) {
        io.out(CANCELLED, cancelledLook(CANCELLED));
        return 0;
      }
      if (row.apps) {
        const removed = await removeApps(false, "kp uninstall", sys, io);
        if (typeof removed === "number") return removed;
        const failed = removed.results.filter((r) => r.error);
        if (failed.length > 0) {
          // 留着 kp 和记录，才能接着删
          io.out([...failed.map((r) => `✗ ${r.item.label} 没有成功：${r.error}`), "", "kp 还没有卸载。处理好后重新运行 kp uninstall。"].join("\n"));
          return 1;
        }
      }
    }
  }
  const result = await withBusy(io, "正在卸载 kp…", () => uninstallKp(sys, home));
  if (result.error) {
    io.err(`✗ 没有卸载：${result.error}`);
    return 1;
  }
  io.out(`✓ 已卸载 kp${result.left ? `\n还有文件留在 ${result.left}，不需要的话可以自己删除。` : ""}`, { end: "已卸载 kp", lines: result.left ? [`还有文件留在 ${result.left}，不需要的话可以自己删除。`] : [] });
  return 0;
}
