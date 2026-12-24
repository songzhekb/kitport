// 安装耗时记录：每次安装写一份 ~/.kitport/logs/install-<时间戳>.json，用来判断哪一项慢。
import { backupStamp, joinFor } from "./common.ts";
import type { Sys } from "./sys.ts";

export interface InstallTiming {
  name: string;
  kind: "package" | "runtime" | "tool";
  ok: boolean;
  /** 没装成功的原因 */
  error?: string;
  /** 从开始处理到结束的毫秒数 */
  totalMs: number;
  /** 其中等下载的毫秒数；不知道时不写 */
  waitMs?: number;
  /** 用的是提前下载好的文件 */
  prefetched?: boolean;
}

export interface InstallLog {
  version: string;
  /** 开始时间（ISO 格式），也用来生成文件名 */
  startedAt: string;
  totalMs: number;
  items: InstallTiming[];
}

const KEEP_LOGS = 10;
const LOG_NAME = /^install-\d{8}-\d{6}\.json$/;

/** 写入耗时记录，返回文件路径；只保留最近 10 份。写入失败时返回 undefined，不抛异常：记录不成不该影响安装 */
export async function saveInstallLog(sys: Sys, log: InstallLog): Promise<string | undefined> {
  const dir = joinFor(sys.platform, sys.homeDir, ".kitport", "logs");
  const path = joinFor(sys.platform, dir, `install-${backupStamp(new Date(log.startedAt))}.json`);
  try {
    await sys.writeFile(path, `${JSON.stringify(log, null, 2)}\n`);
  } catch {
    return undefined;
  }
  try {
    // 文件名里是时间，按名称排序就是按时间排序
    const logs = (await sys.readDir(dir)).filter((name) => LOG_NAME.test(name)).sort();
    for (const name of logs.slice(0, -KEEP_LOGS)) await sys.removeFile(joinFor(sys.platform, dir, name));
  } catch {
    // 旧记录没清理掉不要紧，下次安装会再清理
  }
  return path;
}
