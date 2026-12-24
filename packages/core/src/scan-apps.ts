// 扫描本机装了哪些能重装的软件（kp init / sync / snapshot 共用）。只读，不改动电脑。
import { classifyBrew, classifyStore, classifyWindows, type Verdict } from "./filters.ts";
import { scanBrew, scanWinget } from "./scan.ts";
import { cachedExec } from "./scan-cache.ts";
import { listStorePackages, lookupStorePackages, type StorePackage, type StoreProduct } from "./store.ts";
import type { Sys } from "./sys.ts";

export type AppSource = "winget" | "msstore" | "brew" | "cask";

export interface ScannedApp {
  source: AppSource;
  /** 安装用的 ID，如 Git.Git、9P1WXPKB68KX、zed */
  id: string;
  name?: string;
}

export interface AppScan {
  apps: ScannedApp[];
  /** 默认不列出、但可以勾选的（公司统一安装的、随系统带来的） */
  optional: ScannedApp[];
  /** 运行环境和版本管理器：不在软件里选，记录版本时处理 */
  runtimes: ScannedApp[];
  /** 系统组件、自带应用、电脑厂商工具的名称 */
  hidden: string[];
  /** 查不到安装用的 ID，要用户自己装的软件名称 */
  manual: string[];
  /** 没扫描成功的部分 */
  warnings: string[];
}

const emptyScan = (warnings: string[] = []): AppScan => ({ apps: [], optional: [], runtimes: [], hidden: [], manual: [], warnings });
const listFor = (scan: AppScan, verdict: Verdict) => (verdict === "runtime" ? scan.runtimes : verdict === "optional" ? scan.optional : scan.apps);

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** 商店软件和某个 winget ID 是不是同一个：包名相同，或者名称和发行商都对得上（只对名称可能误删） */
export function isSameApp(wingetId: string, pkg: StorePackage, product?: StoreProduct): boolean {
  if (wingetId.toLowerCase() === pkg.name.toLowerCase()) return true;
  const dot = wingetId.indexOf(".");
  const vendor = plain(wingetId.slice(0, dot));
  const publisher = plain(product?.publisher ?? "");
  if (dot < 0 || !vendor || !publisher.startsWith(vendor)) return false;
  return [product?.title, pkg.title].some((t) => t !== undefined && plain(t) === plain(wingetId.slice(dot + 1)));
}

/** winget export 不给名称：XP 开头的商店 ID 看不出是什么，单独查一下。第一行是「Found PowerToys [XP…]」，开头的词随系统语言变化 */
async function wingetStoreName(sys: Sys, id: string): Promise<string | undefined> {
  const res = await cachedExec(sys, "winget", ["show", "--id", id, "-e", "-s", "msstore", "--accept-source-agreements"], { timeoutMs: 20000 });
  const line = res.stdout.split(/[\r\n]+/).find((l) => l.trimEnd().endsWith(`[${id}]`));
  return line?.trim().slice(0, -id.length - 2).trim().replace(/^\S+\s+(?=\S)/, "") || undefined;
}

async function scanWindowsApps(sys: Sys): Promise<AppScan> {
  const scan = emptyScan();
  const add = (verdict: Verdict, app: ScannedApp) => {
    if (verdict === "hide") scan.hidden.push(app.name ?? app.id);
    else listFor(scan, verdict).push(app);
  };
  const [winget, store] = await Promise.all([scanWinget(sys), listStorePackages(sys)]);

  if (!winget.available) scan.warnings.push("没有找到 winget，只能列出商店软件");
  if (winget.warning) scan.warnings.push(winget.warning);
  if (!store) scan.warnings.push("无法读取从微软商店装的软件");

  // 先过滤再查：隐藏的软件不用发给微软
  const candidates: StorePackage[] = [];
  for (const pkg of store?.packages ?? []) {
    if (!pkg.title || classifyStore(pkg.name, pkg.title) === "hide") scan.hidden.push(pkg.title ?? pkg.name);
    else if (!winget.packages.some((w) => isSameApp(w.id, pkg))) candidates.push(pkg);
  }
  const [names, found] = await Promise.all([
    Promise.all(winget.packages.map((w) => (w.source === "msstore" ? wingetStoreName(sys, w.id) : undefined))),
    store ? lookupStorePackages(sys, store, candidates) : [],
  ]);

  winget.packages.forEach((w, i) => {
    const app: ScannedApp = { source: w.source === "msstore" ? "msstore" : "winget", id: w.id, name: names[i] };
    add(classifyWindows({ wingetId: w.id, name: app.name }), app);
  });
  const known = new Set(winget.packages.map((w) => w.id.toLowerCase()));
  for (const r of found) {
    const title = r.package.title!;
    if (r.status !== "found") scan.manual.push(title);
    else if (!known.has(r.product.id.toLowerCase()) && !winget.packages.some((w) => isSameApp(w.id, r.package, r.product))) {
      add(classifyStore(r.package.name, title), { source: "msstore", id: r.product.id, name: r.product.title ?? title });
    }
  }
  if (found.some((r) => r.status === "error")) scan.warnings.push("有的商店软件没查成功，可以稍后重新运行");
  return scan;
}

async function scanMacApps(sys: Sys): Promise<AppScan> {
  const brew = await scanBrew(sys);
  const scan = emptyScan();
  if (!brew.available) scan.warnings.push("没有找到 Homebrew，无法列出已安装的软件");
  if (brew.warning) scan.warnings.push(brew.warning);
  for (const { source, id } of brew.packages) {
    const verdict = classifyBrew(source, id);
    if (verdict === "hide") scan.hidden.push(id);
    else listFor(scan, verdict).push({ source, id });
  }
  return scan;
}

export async function scanApps(sys: Sys): Promise<AppScan> {
  const scan =
    sys.platform === "windows"
      ? await scanWindowsApps(sys)
      : sys.platform === "macos"
        ? await scanMacApps(sys)
        : emptyScan(["只支持 Windows 和 macOS"]);
  const label = (a: ScannedApp) => (a.name ?? a.id).toLowerCase();
  const byLabel = (a: ScannedApp, b: ScannedApp) => (label(a) < label(b) ? -1 : label(a) > label(b) ? 1 : 0);
  return { ...scan, apps: scan.apps.sort(byLabel), optional: scan.optional.sort(byLabel), runtimes: scan.runtimes.sort(byLabel) };
}
