// kp check：检查本机和清单是否一致。
import { checkDetails, checkMachine, formatCheckReport, onlySelected, type Sys } from "@kitport/core";
import { checkLines } from "./check-view.ts";
import { quoteArg, withBusy, type CliIO } from "./io.ts";
import { loadManifestForCli, rememberTarget, resolveTarget } from "./manifest-target.ts";
import { readPersonalKit } from "./own-kit.ts";
import { compareSettings, pendingTodos, todoText } from "./settings-sync.ts";

export async function handleCheck(args: string[], sys: Sys, io: CliIO): Promise<number> {
  let input: string | undefined;

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      io.out("用法：kp check [地址]");
      return 0;
    } else if (arg.startsWith("-")) {
      io.err(`未知选项：${arg}\n用法：kp check [地址]`);
      return 1;
    } else if (input === undefined) {
      input = arg;
    } else {
      io.err(`参数过多：${arg}\n用法：kp check [地址]`);
      return 1;
    }
  }

  const target = await resolveTarget(input, "check", sys, io);
  if (!target) return 1;

  const { resolved, proxyUrl } = await loadManifestForCli(target, `kp check ${quoteArg(target)}`, sys, io);
  if (!resolved) return 1;
  await rememberTarget(target, sys);

  const { report, settings } = await withBusy(io, "正在检查本机环境…", async () => {
    const [found, personal] = await Promise.all([checkMachine(resolved, sys), readPersonalKit(target, sys, proxyUrl)]);
    const installed = found.packages.filter((p) => p.status === "installed").map((p) => p.id);
    return {
      report: personal?.synced?.synced ? onlySelected(found, personal.synced.failed ?? []) : personal ? { ...found, fixCommand: "kp sync" } : found,
      settings: personal && (await compareSettings(sys, personal.place, personal.settings, installed)),
    };
  });
  const state = settings?.same ? "same" : settings && settings.lines.length > 0 ? "differ" : undefined;
  const differ = settings !== undefined && settings.lines.length > 0;
  if (io.screen) {
    const details = checkDetails(report, state);
    // 设置也要处理时，下面统一写一次
    if (differ) details.fixes = details.fixes.filter((f) => !/^运行 kp sync( \S+)?$/.test(f));
    io.screen.step("检查", details.source);
    io.screen.print(checkLines(details, io.screen.columns() - 2));
  }
  else io.out(formatCheckReport(report, state));
  if (differ) {
    const lines = [...settings.lines, "", "运行 kp sync 处理"];
    io.out(["设置和清单不同：", ...lines].join("\n"), { step: "设置和清单不同", lines });
  }
  const todos = await pendingTodos(sys);
  if (todos.length > 0) {
    io.out(todoText(todos).join("\n"), { step: "还要你自己做", lines: todos });
  }
  return report.ok ? 0 : 1;
}
