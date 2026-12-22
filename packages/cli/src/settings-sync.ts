// kp sync 里的软件设置：安装前说明会改什么并确认，安装后再写入，这样下载时不用守着。
import {
  applyRestore,
  findMissingFonts,
  parseSettings,
  planRestore,
  readSettingsFile,
  readSyncedSettings,
  runningApps,
  saveSyncedSettings,
  settingsRules,
  type RestorePlan,
  type StoredAppSettings,
  type Sys,
} from "@kitport/core";
import { settingsName } from "./scan-view.ts";

type Target = { app: string; vault?: string };

interface SettingsSyncIO {
  out(text: string): void;
  err(text: string): void;
  busy<T>(text: string, run: () => Promise<T>): Promise<T>;
  confirm(prompt: string, fallback: boolean): Promise<boolean>;
}

const sameTarget = (a: Target, b: Target) => a.app === b.app && a.vault === b.vault;
const sameContent = (a: StoredAppSettings, b: StoredAppSettings) => JSON.stringify(a) === JSON.stringify(b);
const uniqueNames = (targets: Target[]) => [...new Set(targets.map(settingsName))].join("、");

/** 如「Zed：12 项，快捷键」。整份替换的文件单独写出来：快捷键可以绑定要运行的命令，不能只算在项数里 */
function describeChanges(plan: RestorePlan): string[] {
  const names = [...new Set(plan.changes.map(settingsName))];
  return names.map((name) => {
    const changes = plan.changes.filter((c) => settingsName(c) === name);
    const whole = changes.filter((c) => settingsRules[c.app]!.files[c.file]!.whole);
    const count = changes.filter((c) => !whole.includes(c)).reduce((n, c) => n + c.settings.length, 0);
    return `${name}：${[...(count > 0 ? [`${count} 项`] : []), ...whole.flatMap((c) => c.settings)].join("，")}`;
  });
}

const describeSkips = (plan: RestorePlan) => plan.skipped.map((s) => `· ${settingsName(s)}${s.file === undefined ? "" : ` 的 ${s.file}`}：${s.reason}`);

/**
 * 读取仓库里的软件设置，说明会改什么并确认。返回安装完成后要做的事（返回值：有没有失败）；没有要做的时返回 undefined。
 * 读不到设置不影响安装软件。
 */
export async function prepareSettings(
  sys: Sys,
  repo: string,
  options: { proxyUrl?: string; yes: boolean; dryRun: boolean },
  io: SettingsSyncIO,
): Promise<(() => Promise<boolean>) | undefined> {
  const read = await io.busy("正在读取软件设置…", () => readSettingsFile(sys, repo, { proxyUrl: options.proxyUrl }));
  if (!read.ok) {
    io.err(`⚠ 没有读到软件设置：${read.message}`);
    return undefined;
  }
  if (!read.file) return undefined;
  const stored = parseSettings(read.file.text);
  if (!stored) {
    io.err("⚠ 看不懂仓库里的软件设置，可能是新版 kp 保存的。运行 kp update 升级后再试。");
    return undefined;
  }

  const synced = await readSyncedSettings(sys);
  // 仓库里的和上次同步时一样：不同之处是本机改的，不能覆盖
  const known = stored.filter((s) => synced.some((o) => sameContent(o, s)));
  const incoming = stored.filter((s) => !known.includes(s));
  const localChanges = (await planRestore(sys, known)).changes;
  if (localChanges.length > 0) io.out(`本机改过 ${uniqueNames(localChanges)} 的设置，保持不变。要更新清单，运行 kp init`);

  const plan = await planRestore(sys, incoming);
  const differs = plan.changes.length > 0;
  let restore = differs;
  if (differs) {
    const running = await runningApps(sys, plan.changes.map((c) => c.app));
    // 上次同步后本机也改过：两边都改了，默认不替换
    const edited = (await planRestore(sys, synced.filter((s) => plan.changes.some((c) => sameTarget(s, c))))).changes;
    io.out(
      [
        "会还原这些软件设置，原来的文件先备份：",
        ...describeChanges(plan),
        ...(edited.length > 0 ? [`⚠ 本机也改过 ${uniqueNames(edited)} 的设置，还原后会换成清单里的。`] : []),
        ...(running.length > 0 ? [`⚠ 请先关闭 ${uniqueNames(running.map((app) => ({ app })))}，否则还原不了。`] : []),
      ].join("\n"),
    );
    if (!options.dryRun) {
      if (!options.yes) restore = await io.confirm(edited.length > 0 ? "还原？[y/N] " : "还原？[Y/n] ", edited.length === 0);
      else if (edited.length > 0) {
        io.out("两边都改过，--yes 不会替换。要还原，运行 kp sync 确认。");
        restore = false;
      }
    }
  }
  if (options.dryRun) {
    const skips = describeSkips(plan);
    if (skips.length > 0) io.out(["不会还原：", ...skips].join("\n"));
    return undefined;
  }

  return async () => {
    let failed = false;
    // 本来就一样时没有要写的，但要记下已经同步过
    if (restore || !differs) {
      // 重新比较：安装期间文件可能变了，刚装的软件也可能已经生成了设置文件
      const now = await planRestore(sys, incoming);
      const running = await runningApps(sys, now.changes.map((c) => c.app));
      const open = now.changes.filter((c) => running.includes(c.app));
      const results = await applyRestore(sys, { ...now, changes: now.changes.filter((c) => !open.includes(c)) });
      const bad = results.filter((r) => !r.ok);
      const good = results.filter((r) => r.ok && !bad.some((b) => sameTarget(b, r)));
      const backups = results.flatMap((r) => (r.backup ? [r.backup] : []));
      failed = bad.length + open.length > 0;
      if (good.length > 0) io.out(`✓ 已还原设置：${uniqueNames(good)}`);
      for (const b of bad) io.out(`✗ ${settingsName(b)} 的 ${b.file}：${b.reason}`);
      if (open.length > 0) io.out(`✗ ${uniqueNames(open)} 正在运行，没有还原设置。关闭后重新运行 kp sync`);
      const skips = describeSkips(now);
      if (skips.length > 0) io.out(["没有还原：", ...skips].join("\n"));
      if (backups.length > 0) io.out(["原来的设置备份在：", ...backups].join("\n"));
      const problems = [...bad, ...open, ...now.skipped];
      const done = incoming.filter((s) => !problems.some((p) => sameTarget(p, s)));
      await saveSyncedSettings(sys, [...synced.filter((o) => !done.some((d) => sameTarget(d, o))), ...done]);
    }
    const fonts = await io.busy("正在检查字体…", () => findMissingFonts(sys, stored));
    if (fonts === undefined) io.out("⚠ 没能检查设置用到的字体是否已安装。");
    else if (fonts.length > 0) io.out(["设置里用到的字体本机没有，需要自己安装：", ...fonts.map((f) => (f.url ? `${f.name}  ${f.url}` : f.name))].join("\n"));
    return failed;
  };
}
