// kp sync 里选「保存」（也就是 kp init）：选内容，再选存到哪里。
import {
  cloudFolder,
  isGhLoggedIn,
  isGitHubRef,
  parseManifest,
  parseSettings,
  readInitDraft,
  readLastManifest,
  saveInitDraft,
  saveLastAction,
  settingsRules,
  type InitDraft,
  type Sys,
} from "@kitport/core";
import { ensureGitHubReachable, switchAccount, type NetCheckMemo } from "./github-access.ts";
import { CANCELLED, cancelledLook, names, SCANNING, withBusy, type CliIO } from "./io.ts";
import { nextStep, notKept, rememberSaved } from "./local-changes.ts";
import { chooseKit, describeKit, isEmptyKit, kitFrom, lastChoices, scanLocal, type ChosenKit, type Scans } from "./local-kit.ts";
import { describeChanges, describeUntouched, mergeIntoRepo, type Extra, type MergedKit } from "./merge-local.ts";
import { fileTarget, gitHubTarget, type SaveTarget } from "./save-target.ts";
import { pickRemovals, pickReplacements, scanLines, settingsLines, type Choices } from "./scan-view.ts";
import { stripColor, type Screen } from "./screen.ts";
import { pickOne } from "./views.ts";

type Merged = MergedKit & { unchanged: boolean; /** 什么都没有选，那里也还没有清单 */ empty: boolean };

const LATER = "选好的内容留在本机，运行 kp sync 接着保存。";

interface SaveOptions {
  /** 刚在勾选页里选过：不用马上再给「重新选择」 */
  justChosen: boolean;
  /** 已经有没保存的草稿 */
  hasDraft: boolean;
  /** 重新选；off 是默认不勾的。取消时返回 undefined */
  reselect: (now: ChosenKit, off: string[]) => Promise<ChosenKit | undefined>;
  /** 另外加入这些 */
  join: (now: ChosenKit, ids: string[]) => ChosenKit;
}

/** 选保存在哪里，下面写明会改什么；回车就是确认。没有保存时返回退出码 */
async function chooseTarget(chosen: ChosenKit, scans: Scans, { justChosen, hasDraft, reselect, join }: SaveOptions, memo: NetCheckMemo, sys: Sys, io: CliIO, screen: Screen): Promise<(SaveTarget & Merged & { chosen: ChosenKit }) | number> {
  // 沿用上次的选择时没有草稿
  let later = hasDraft ? LATER : "";
  const last = await readLastManifest(sys);
  const lastRepo = last !== undefined && isGitHubRef(last) ? last.slice("github:".length) : undefined;
  const file = await fileTarget(last, sys);
  let github: SaveTarget | undefined;
  // 上次存在 GitHub：先看那里有什么，才能写明会改什么
  let offline = false;
  if (lastRepo !== undefined) {
    offline = !(await withBusy(io, "正在检查网络…", () => ensureGitHubReachable(sys, memo, false)));
    if (!offline && (await isGhLoggedIn(sys, memo.proxyUrl))) {
      const found = await gitHubTarget(lastRepo, memo, sys, io);
      if (typeof found !== "number") github = found;
    }
  }
  let place: SaveTarget["place"] = lastRepo === undefined ? "file" : "github";
  const extra: Record<SaveTarget["place"], Extra> = { file: { useMine: [] }, github: { useMine: [] } };
  const merge = (target: SaveTarget | { error: string }): Merged | { error: string } => {
    if ("error" in target) return target;
    const found = mergeIntoRepo(chosen, scans, target, extra[target.place]);
    if ("error" in found) return found;
    return { ...found, empty: !target.file && isEmptyKit(chosen), unchanged: target.file !== undefined && found.changes.added.length + found.changes.updated.length + found.removed.length === 0 };
  };
  const finish = async (target: SaveTarget, plan: Merged) => {
    if (!plan.empty) return { ...target, ...plan, chosen };
    await saveInitDraft(sys, undefined);
    io.out("什么都没有选，没有保存。");
    return 0;
  };
  const failed = (message: string) => {
    io.err(`✗ ${message}${later && `\n${later}`}`);
    return 1;
  };
  /** 换成新选的：先留草稿，另外选的重新来 */
  const change = async (next: ChosenKit) => {
    chosen = next;
    later = LATER;
    [extra.file, extra.github] = [{ useMine: [] }, { useMine: [] }];
    await saveInitDraft(sys, draftOf(next));
  };

  for (;;) {
    const plans = { file: merge(file), github: github && merge(github) };
    const plan = plans[place];
    const active = plan && !("error" in plan) ? plan : undefined;
    const { undecided = [], fresh = [], conflicts = [], deleted = [] } = active ?? {};
    const rows = [
      { key: "file" as const, name: "文件", detail: "name" in file ? file.name : "不用登录，要自己传文件" },
      { key: "github" as const, name: "GitHub", detail: github?.name ?? (lastRepo !== undefined ? `${lastRepo}；${offline ? "现在连不上" : "需登录"}` : "需登录，不用传文件") },
      ...(github ? [{ key: "account" as const, name: "其他 GitHub 账号", detail: "" }] : []),
      ...(fresh.length > 0 ? [{ key: "join" as const, name: `加入新发现的 ${fresh.length} 项`, detail: "" }] : []),
      ...(!justChosen || deleted.length > 0 ? [{ key: "again" as const, name: "重新选择要同步的内容…", detail: "" }] : []),
      ...(conflicts.length > 0 ? [{ key: "replace" as const, name: "用本机的设置换掉清单里的…", detail: "" }] : []),
      ...(undecided.length > 0 || extra[place].removals?.length ? [{ key: "remove" as const, name: "从清单里删除本机没有的内容…", detail: "" }] : []),
    ];
    const planOf = (key: (typeof rows)[number]["key"]) => (key === "file" || key === "github" ? plans[key] : undefined);
    const row = await pickOne(screen, {
      title: "保存到哪里？",
      rows,
      selected: rows.find((r) => r.key === place)!,
      enter: ({ key }) => {
        const plan = planOf(key);
        if (!plan) return key === "github" && !offline ? "登录" : "下一步";
        return "error" in plan || plan.unchanged || plan.empty ? "结束" : "保存";
      },
      notes: ({ key }) => {
        const plan = planOf(key);
        if (!plan) return key === "github" ? [{ text: describeKit(parseManifest(chosen.kit, "清单").manifest!, chosen.settings) }] : [];
        if ("error" in plan) return [{ text: plan.error, warn: true }];
        if (plan.empty) return [{ text: "什么都没有选" }];
        const found = plan.fresh.length > 0 ? [{ text: `新发现 ${plan.fresh.length} 项，还没有加入：${names(plan.fresh.map((f) => f.name))}`, warn: true }] : [];
        const reasons = describeUntouched(plan);
        if (plan.unchanged) return [{ text: "清单没有变化" }, ...reasons, ...found];
        if (!(key === "file" ? "file" in file : github?.file !== undefined)) return [{ text: describeKit(parseManifest(plan.next.kit, "清单").manifest!, plan.next.settings) }, ...found];
        // 上面已经说明原因的不再算进「其余」
        const explained = [...plan.newer, ...plan.conflicts.flatMap((c) => (c.used ? [] : [c.app]))].filter((a) => !plan.settingsUpdated.includes(a)).length + plan.gone.length;
        const others = plan.changes.kept - plan.removed.length - explained;
        return [
          ...describeChanges(plan.changes, plan.removed).map((text) => ({ text })),
          ...(plan.losesComments ? [{ text: "kit.yaml 里手写的注释不会保留，可在 GitHub 历史记录里找回。", warn: true }] : []),
          ...reasons,
          ...found,
          ...(others > 0 ? [{ text: `其余 ${others} 项不变` }] : []),
        ];
      },
    });
    if (!row) {
      // 本来就没有要保存的，不留草稿
      if (active?.unchanged) return { ...(place === "file" ? (file as SaveTarget) : github!), ...active, chosen };
      io.out(`没有保存。${later}`);
      return 0;
    }
    if (row.key === "again") {
      const next = await reselect(chosen, deleted.map((d) => d.id));
      if (next) await change(next);
      continue;
    }
    if (row.key === "join") {
      await change(join(chosen, fresh.map((f) => f.id)));
      continue;
    }
    if (row.key === "replace") {
      extra[place].useMine = (await pickReplacements(conflicts, extra[place].useMine, screen)) ?? extra[place].useMine;
      continue;
    }
    if (row.key === "remove") {
      const { removals } = extra[place];
      const { gone } = active!;
      extra[place].removals = (await pickRemovals([...(removals ?? []), ...undecided], removals ?? gone, gone, screen)) ?? removals;
      continue;
    }
    if (row.key === "file") {
      const plan = plans.file;
      return "error" in plan ? failed(plan.error) : finish(file as SaveTarget, plan);
    }
    if (row.key === "github" && github) {
      const plan = plans.github!;
      return "error" in plan ? failed(plan.error) : finish(github, plan);
    }
    if (row.key === "account") await switchAccount(github!.name!.split("/")[0]!, memo.proxyUrl, sys, io);
    const found = await gitHubTarget(lastRepo, memo, sys, io);
    // 不想装 gh：回到选择页，可以改存成文件
    if (found === 0) continue;
    if (typeof found === "number") {
      if (later) io.out(later);
      return found;
    }
    github = found;
    extra.github = { useMine: [] };
    place = "github";
    // 那里还没有清单：不会改掉什么，直接保存。换账号时回到选择页，让用户看到存到哪
    if (row.key === "github" && !found.file) {
      const plan = merge(found);
      return "error" in plan ? failed(plan.error) : finish(found, plan);
    }
  }
}

const draftOf = ({ choices, addBack }: ChosenKit): InitDraft => ({ choices, ...(addBack.length > 0 && { addBack }) });

/** kp sync 里选「保存」（也就是 kp init）：选好后先存在本地，再选保存在哪里；选 GitHub 时才登录、建私有仓库。中断后重新运行会用上次的勾选接着保存 */
export async function handleInit(args: string[], sys: Sys, io: CliIO, chooseAgain = false): Promise<number> {
  if (args.includes("--dry-run")) return handleInitPreview(args, sys, io);
  if (args.length > 0) {
    io.err(`未知参数：${args.join(" ")}\n运行 kp help 查看用法。`);
    return 1;
  }
  if (!io.screen || io.isInteractive?.() === false) {
    io.err("保存要在终端里勾选，请直接在终端窗口里运行。");
    return 1;
  }
  const draft = await readInitDraft(sys);
  const last = await lastChoices(sys);
  const current = await lastChoices(sys, draft?.choices);
  if (!current) io.out("保存本机的软件、开发环境，以及软件里的主题、字体等设置。\n不保存密码和密钥。");
  const scans = await withBusy(io, SCANNING, () => scanLocal(sys));
  const { scan, env, settings } = scans;
  // 列表为空时没有勾选页可以显示提醒；软件没扫描出来就不要接着保存
  const noApps = scan.apps.length + scan.optional.length === 0;
  if (noApps && scan.warnings.length > 0) {
    io.err([...scan.warnings.map((w) => `✗ ${w}`), "没有列出任何软件，所以没有继续。处理好后重新运行 kp sync。"].join("\n"));
    return 1;
  }
  if (env.runtimes.length + env.tools.length === 0) for (const w of env.warnings) io.err(`⚠ ${w}`);
  const { screen } = io;
  const kitOf = (choices: Choices, addBack?: string[]) => kitFrom(scans, choices, sys, addBack);
  const reselect = async (now: ChosenKit, off: string[]) => {
    const unticked = Object.fromEntries(off.map((id) => [id, false]));
    const next = await chooseKit(scan, env, settings, sys, screen, last && { ...last, ...unticked }, { ...now.choices, ...unticked });
    if (!next) return undefined;
    const choices = { ...next.choices };
    // 仍然没勾的保持原样：保存页照样说明没有加回
    for (const id of off) {
      if (choices[id]) continue;
      if (now.choices[id] === undefined) delete choices[id];
      else choices[id] = now.choices[id]!;
    }
    return kitOf(choices, [...new Set([...now.addBack, ...off.filter((id) => next.choices[id])])]);
  };
  const join = (now: ChosenKit, ids: string[]) => kitOf({ ...now.choices, ...Object.fromEntries(ids.map((id) => [id, true])) }, now.addBack);

  let chosen = current && kitOf(current, draft?.addBack);
  // 上次选的本机都没有了：重新走一遍勾选页
  const justChosen = chooseAgain || !chosen || (!draft && isEmptyKit(chosen));
  if (justChosen) {
    chosen = await chooseKit(scan, env, settings, sys, screen, last);
    if (!chosen) {
      io.out(CANCELLED, cancelledLook(CANCELLED));
      return 0;
    }
    if (isEmptyKit(chosen)) {
      io.out("什么都没有选，没有保存。");
      return 0;
    }
    await saveInitDraft(sys, draftOf(chosen));
  }

  const target = await chooseTarget(chosen!, scans, { justChosen, hasDraft: justChosen || draft !== undefined, reselect, join }, {}, sys, io, screen);
  if (typeof target === "number") return target;
  const { next, unchanged, deleted, synced } = target;
  // 可能在最后一页重新选过
  chosen = target.chosen;
  const problem = unchanged ? undefined : await withBusy(io, "正在保存…", () => target.save(next));
  if (problem !== undefined) {
    // 重新运行就接着保存，不用再选
    await saveInitDraft(sys, draftOf(chosen));
    io.err(`✗ ${problem}\n${LATER}`);
    return 1;
  }
  await saveInitDraft(sys, undefined);
  await rememberSaved(sys, target, {
    choices: { ...chosen.choices, ...notKept(deleted) },
    // 有冲突的没有存进清单，不能记成见过，否则 kp sync 看不出本机改过
    vaults: target.conflicts.some((c) => !c.used && settingsRules[c.app]?.vaults) ? [] : chosen.vaults,
    kit: next.kit,
    mine: synced.mine,
    gone: target.gone,
    removed: target.removed,
    apps: ((chosen.settings !== undefined && parseSettings(chosen.settings)) || []).map((s) => s.app),
    settings: synced.settings,
  });
  await saveLastAction(sys, "save");
  const next2 = unchanged ? [] : nextStep(target, cloudFolder(sys, target.ref));
  const done = unchanged ? "清单没有变化" : "已保存";
  io.out([`✓ ${done}：${target.label}`, ...next2].join("\n"), { end: done, detail: target.label, lines: next2 });
  return 0;
}

/** 预览保存：在终端里选好后显示会生成的清单；不能勾选或加了 --all 时只列出扫描结果。都不保存 */
async function handleInitPreview(args: string[], sys: Sys, io: CliIO): Promise<number> {
  const unknown = args.filter((a) => a !== "--dry-run" && a !== "--all");
  if (unknown.length > 0) {
    io.err(`未知参数：${unknown.join(" ")}\n运行 kp help 查看用法。`);
    return 1;
  }
  io.out("预览，不保存，也不改动本机。");
  const { scan, env, settings } = await withBusy(io, SCANNING, () => scanLocal(sys));
  const settingsPart = settingsLines(settings, io.screen?.columns() ?? 100);
  if (settingsPart.length > 0) settingsPart.unshift("");
  if (io.screen && !args.includes("--all") && io.isInteractive?.() !== false) {
    const chosen = await chooseKit(scan, env, settings, sys, io.screen, await lastChoices(sys));
    if (!chosen) {
      io.out(CANCELLED, cancelledLook(CANCELLED));
      return 0;
    }
    io.screen.print(["", "  会生成这样的清单（没有保存）", "", ...chosen.kit.trimEnd().split("\n").map((l) => (l ? `  ${l}` : "")), ...settingsPart]);
    return 0;
  }
  const lines = [...scanLines(scan, env, args.includes("--all")), ...settingsPart];
  if (io.screen) io.screen.print(["", ...lines]);
  else io.out(lines.map((l) => stripColor(l).replace(/^ {2}/, "").trimEnd()).join("\n"));
  return scan.apps.length === 0 && scan.warnings.length > 0 ? 1 : 0;
}
