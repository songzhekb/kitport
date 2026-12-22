// Windows：安装前先同时下载后面几个软件，安装仍然一个一个来（Windows Installer 同一时间只允许一个 MSI 安装）。
// 做法：winget download 下载到临时目录，再把安装文件移到 winget 自己的临时文件夹。
// winget install 发现文件已经在、校验值也一致，就不再下载（2026-12-22 实测，v1.30）。
// 任何一步不成功都不要紧：winget install 会照常自己下载。
import { isStoreId, joinFor } from "./common.ts";
import { createProgressParser } from "./progress.ts";
import type { Sys } from "./sys.ts";

const PARALLEL = 3;

type OnProgress = (fraction: number | undefined) => void;

export interface Prefetch {
  /**
   * 从还没装的里面选下一个装哪个，免得一个大文件挡住后面已经下载好的：
   * 已经下载好的 → 要由 winget install 自己下载的（趁别的还在下载）→ 下载得最多的
   */
  next(ids: string[]): string;
  /** 还在下载 */
  downloading(id: string): boolean;
  /** 等到其中任何一个下载结束；等的时候报告 shown 的进度 */
  waitAny(ids: string[], shown: string, onProgress: OnProgress): Promise<void>;
  /** 下载好的文件；没有提前下载或没成功时为 undefined */
  file(id: string): string | undefined;
}

interface Job {
  state: "downloading" | "ready" | "failed";
  done: Promise<void>;
  file?: string;
  fraction?: number;
  listener?: OnProgress;
}

/** 9 开头的商店软件要登录微软账号才能单独下载，留给 winget install */
const canDownload = (id: string) => !(isStoreId(id) && id.startsWith("9"));

/** winget 先看 TMP 再看 TEMP，和 sys.tempDir 的顺序不同 */
const wingetTemp = (sys: Sys) => sys.env("TMP") || sys.env("TEMP") || sys.tempDir;

/** indent：依赖里也有 PackageIdentifier，只取顶层的。按文字读，版本 1.10 不会变成 1.1 */
const yamlValue = (text: string, key: string, indent = "") =>
  [...text.matchAll(new RegExp(`^${indent}${key}:[ ]*['"]?([^'"\\r\\n]+?)['"]?[ ]*\\r?$`, "gm"))].map((m) => m[1]!);

/** 开始下载，不等它们完成 */
export function startPrefetch(sys: Sys, ids: string[], timeoutMs: number): Prefetch {
  const jobs = new Map<string, Job>();
  let running = 0;
  const waiting: (() => void)[] = [];
  for (const id of ids.filter(canDownload)) {
    const job: Job = { state: "downloading", done: Promise.resolve() };
    const run = async () => {
      if (running >= PARALLEL) await new Promise<void>((next) => waiting.push(next));
      else running++;
      try {
        job.file = await download(sys, id, timeoutMs, (fraction) => {
          job.fraction = fraction;
          job.listener?.(fraction);
        });
      } catch {
        // 留给 winget install 自己下载
      }
      job.state = job.file ? "ready" : "failed";
      // 直接把名额让给下一个
      const next = waiting.shift();
      if (next) next();
      else running--;
    };
    job.done = run();
    jobs.set(id, job);
  }
  const score = (id: string) => {
    const job = jobs.get(id);
    if (job?.state === "ready") return 3;
    return job?.state === "downloading" ? (job.fraction ?? 0) : 2;
  };
  return {
    // 一样时按原来的顺序
    next: (ids) => ids.reduce((best, id) => (score(id) > score(best) ? id : best)),
    downloading: (id) => jobs.get(id)?.state === "downloading",
    async waitAny(ids, shown, onProgress) {
      const job = jobs.get(shown)!;
      onProgress(job.fraction);
      job.listener = onProgress;
      await Promise.race(ids.map((id) => jobs.get(id)?.done));
      job.listener = undefined;
    },
    file: (id) => jobs.get(id)?.file,
  };
}

async function download(sys: Sys, id: string, timeoutMs: number, onProgress: OnProgress): Promise<string | undefined> {
  const dir = joinFor(sys.platform, wingetTemp(sys), "kitport-download", id);
  const clean = async () => {
    for (const f of await sys.readDir(dir).catch(() => [])) await sys.removeFile(joinFor(sys.platform, dir, f)).catch(() => {});
  };
  // 上次中断时可能留下了没用的文件
  await clean();
  const parse = createProgressParser();
  const args = ["download", "--id", id, "-e", "--source", isStoreId(id) ? "msstore" : "winget", "--skip-dependencies"];
  const res = await sys.exec("winget", [...args, "--download-directory", dir, "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"], {
    timeoutMs,
    pty: true,
    onOutput: (chunk) => onProgress(parse(chunk)),
  });
  try {
    return res.exitCode === 0 ? await handOver(sys, dir) : undefined;
  } finally {
    await clean();
  }
}

/** 把下载好的安装文件放到 winget install 会去找的位置：%TEMP%\WinGet\<ID>.<版本>\<SHA256> */
async function handOver(sys: Sys, dir: string): Promise<string | undefined> {
  const files = await sys.readDir(dir);
  const yaml = files.find((f) => f.toLowerCase().endsWith(".yaml"));
  const installers = files.filter((f) => f !== yaml);
  if (!yaml || installers.length !== 1) return undefined;
  const text = await sys.readFile(joinFor(sys.platform, dir, yaml));
  const id = yamlValue(text, "PackageIdentifier")[0];
  const version = yamlValue(text, "PackageVersion")[0];
  const hashes = yamlValue(text, "InstallerSha256", "[ -]*");
  // 名称里有特殊字符时 winget 会改写文件夹名，不去猜
  if (!id || !version || hashes.length !== 1 || !/^[\w.+-]+$/.test(`${id}.${version}`) || !/^[0-9a-f]{64}$/i.test(hashes[0]!)) return undefined;
  const target = joinFor(sys.platform, wingetTemp(sys), "WinGet", `${id}.${version}`, hashes[0]!.toLowerCase());
  await sys.renameFile(joinFor(sys.platform, dir, installers[0]!), target);
  return target;
}
