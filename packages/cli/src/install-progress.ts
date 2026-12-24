// 显示安装进度：有画面时每项一行原地更新，否则用文字。
import { countInstallActions, depNames, InstallProgress, type DepsPlan, type InstallStep, type ProgressSink } from "@kitport/core";
import { showInstallProgress, type InstallProgressView } from "./apply-view.ts";
import type { CliIO } from "./io.ts";

/** 显示安装进度；有画面时每项一行原地更新，否则用文字。run 结束后画面停在最后的结果 */
export async function withInstallProgress<T>(
  depsPlan: DepsPlan,
  steps: InstallStep[],
  io: CliIO,
  run: (progress: ProgressSink) => Promise<T>,
  /** 前面已经有标题时不用再写 */
  step: string | undefined = "安装",
  failedText?: string,
): Promise<T> {
  const total = countInstallActions(depsPlan) + steps.length;
  // 只改 PATH 时没有要显示的项
  if (!io.screen || total === 0) return run(new InstallProgress(total, { line: io.err, status: io.status }));
  if (step) io.screen.step(step);
  const view: InstallProgressView = showInstallProgress(depNames(depsPlan), steps, io.screen, failedText);
  try {
    return await run(view);
  } finally {
    view.finish();
  }
}
