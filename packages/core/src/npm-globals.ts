// npm 全局安装的命令行工具（只读）。
import { joinFor } from "./common.ts";
import { cachedExec } from "./scan-cache.ts";
import type { Sys } from "./sys.ts";

export interface ScannedTool {
  /** 清单 tools 的键，如 npm:pnpm */
  name: string;
  version: string;
}

const NPM_TIMEOUT_MS = 15000;

/** 清单接受的版本写法（同 manifest.ts）：stable 这类别名、path: 这类本地路径不能写进清单 */
export const MANIFEST_VERSION = /^([a-z][a-z0-9-]*-)?\d[0-9a-z.+-]*$/i;

/** npm 自带的，跟着 node 一起装 */
const BUNDLED_PACKAGES = new Set(["npm", "corepack"]);

/** 读全局 node_modules 目录里各个包的 package.json（`npm ls -g` 要十几秒） */
export async function scanNpmGlobals(sys: Sys): Promise<{ tools: ScannedTool[]; warnings: string[] }> {
  // 全局目录可以由用户改，也随 nvm 等切换，所以问 npm，不从 node 的路径推
  const res = await cachedExec(sys, "npm", ["config", "get", "prefix"], { cwd: sys.homeDir, timeoutMs: NPM_TIMEOUT_MS });
  if (res.notFound) return { tools: [], warnings: [] };
  const prefix = res.stdout.trim().split(/\r?\n/).at(-1)?.trim();
  if (res.exitCode !== 0 || !prefix) {
    return { tools: [], warnings: [`npm 全局工具没有列入：${res.timedOut ? "查询全局目录超时" : "查不到全局目录"}`] };
  }
  const root = joinFor(sys.platform, prefix, ...(sys.platform === "windows" ? [] : ["lib"]), "node_modules");
  if (!(await sys.exists(root))) return { tools: [], warnings: [] };

  const top = (await sys.readDir(root)).filter((d) => !d.startsWith("."));
  const dirs = await Promise.all(
    top.map(async (d) => {
      if (!d.startsWith("@")) return [d];
      const inner = await sys.readDir(joinFor(sys.platform, root, d)).catch(() => []);
      return inner.filter((i) => !i.startsWith(".")).map((i) => `${d}/${i}`);
    }),
  );

  const tools: ScannedTool[] = [];
  const warnings: string[] = [];
  await Promise.all(
    dirs.flat().map(async (dir) => {
      if (BUNDLED_PACKAGES.has(dir)) return;
      const file = joinFor(sys.platform, root, dir, "package.json");
      // 卸载后可能留下空目录
      if (!(await sys.exists(file))) return;
      try {
        const pkg = JSON.parse(await sys.readFile(file));
        if (typeof pkg?.name !== "string" || typeof pkg?.version !== "string" || !MANIFEST_VERSION.test(pkg.version)) throw new Error();
        // npm link 的本地包：公开的 npm 上没有，或者是别人发布的同名包
        if (await sys.isLink(joinFor(sys.platform, root, dir))) warnings.push(`npm 全局工具 ${pkg.name} 没有列入：它是用 npm link 链接的本地项目`);
        else if (pkg.private === true) warnings.push(`npm 全局工具 ${pkg.name} 没有列入：它没有公开发布，其他电脑上装不了`);
        else tools.push({ name: `npm:${pkg.name}`, version: pkg.version });
      } catch {
        warnings.push(`npm 全局工具 ${dir} 没有列入：读不出名称和版本`);
      }
    }),
  );
  return { tools, warnings: warnings.sort() };
}
