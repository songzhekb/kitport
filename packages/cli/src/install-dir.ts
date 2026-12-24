// 软件和开发环境装到哪个盘：--dir 参数和选择位置。
import {
  appsRoot,
  checkDrive,
  devRoot,
  listDrives,
  parseInstallDir,
  pickFolder,
  readInstallDir,
  saveInstallDir,
  systemDrive,
  type ReviewNote,
  type Sys,
} from "@kitport/core";
import { CANCELLED, defaultAsk, withBusy, type CliIO } from "./io.ts";

/** 取出 --dir D:\Tools（也可以写 --dir=…）；后面没写时 dir 为空字符串 */
export function takeDir(args: string[]): { rest: string[]; dir?: string } {
  const at = args.findIndex((a) => a === "--dir" || a.startsWith("--dir="));
  if (at < 0) return { rest: args };
  const joined = args[at]!.startsWith("--dir=");
  const next = args[at + 1];
  const dir = joined ? args[at]!.slice("--dir=".length) : next === undefined || next.startsWith("-") ? "" : next;
  return { rest: args.filter((_, i) => i !== at && (joined || dir === "" || i !== at + 1)), dir };
}

/** 这次要装的内容里，哪些可以换位置 */
export interface Movable {
  apps: boolean;
  dev: boolean;
}

/** 软件和开发环境各装到哪个文件夹；不支持换位置的软件装完才知道，在完成页列出，这里不提 */
export const placesIn = (dir: string, movable: Movable): Required<ReviewNote>[] =>
  [
    ...(movable.apps ? [{ label: "软件装到", value: appsRoot(dir) }] : []),
    ...(movable.dev ? [{ label: "开发环境装到", value: devRoot(dir).replace(/\\mise$/, "") }] : []),
  ].map((n) => ({ ...n, text: `${n.label} ${n.value}` }));

/**
 * 软件装到哪里，返回盘符或文件夹；没有选过、也不用问时 dir 为空，用各软件的默认位置。
 * asked：用户用 --dir 写的。以前没选过、又有几块硬盘时才问
 */
export async function chooseDir(asked: string | undefined, canPrompt: boolean, sys: Sys, io: CliIO): Promise<{ dir?: string; error?: string }> {
  if (sys.platform !== "windows") return asked === undefined ? {} : { error: "--dir 目前只支持 Windows" };
  const drivesOf = () => withBusy(io, "正在检查硬盘…", () => listDrives(sys));

  if (asked !== undefined) {
    const parsed = parseInstallDir(asked, sys);
    const problem = "error" in parsed ? parsed.error : await checkDrive(parsed.dir, await drivesOf(), sys);
    if ("error" in parsed || problem) return { error: `✗ --dir：${problem}。没有安装。` };
    await saveInstallDir(sys, parsed.dir);
    return { dir: parsed.dir };
  }
  const saved = await readInstallDir(sys);
  if (saved !== undefined) {
    // 不悄悄改装到别的盘
    const problem = await checkDrive(saved, [], sys);
    return problem ? { error: `✗ ${problem}，没有安装。接上后重新运行，或用 --dir ${systemDrive(sys)[0]} 装到 ${systemDrive(sys)[0]} 盘。` } : { dir: saved };
  }
  if (!canPrompt) return {};
  const drives = await drivesOf();
  if (drives.length < 2) return {};
  // 窗口默认停在剩余空间最大的非系统盘
  const start = `${drives.sort((a, b) => Number(a.system) - Number(b.system) || b.freeBytes - a.freeBytes)[0]!.name}\\`;
  // 装到哪里选好后再说，不说两遍
  io.out("请在弹出的窗口里选择安装位置。", { step: "选择安装位置", lines: ["请在弹出的窗口里选择"] });
  let title = "选择安装位置";
  let tries = 0;
  while (tries < 3) {
    let answer = await withBusy(io, "等待选择…", () => pickFolder(sys, title, start));
    if (answer === "") break;
    if (answer === undefined) {
      // 窗口弹不出来（如远程命令行），改成输入
      tries++;
      answer = (await (io.ask ?? defaultAsk)(`窗口没有弹出，请输入安装位置，回车选 ${start}：`)).trim() || start;
    }
    const parsed = parseInstallDir(answer, sys);
    const problem = "error" in parsed ? parsed.error : await checkDrive(parsed.dir, drives, sys);
    if ("error" in parsed || problem) {
      io.err(`✗ ${problem}。`);
      // 窗口会挡住终端，原因也写在窗口标题里
      title = `${problem}，请重新选择`;
      continue;
    }
    await saveInstallDir(sys, parsed.dir);
    return { dir: parsed.dir };
  }
  return { error: CANCELLED };
}
