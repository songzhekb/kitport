import { expect, test } from "bun:test";
import { wrapText } from "../src/wrap.ts";

const width = (l: string) => Bun.stringWidth(l, { ambiguousIsNarrow: false });

test("在标点后断开，最后一行不会只剩几个字", () => {
  expect(wrapText("本机原来的设置已备份，和设置文件在同一文件夹，文件名带 kitport-backup。", 60)).toEqual(["本机原来的设置已备份，和设置文件在同一文件夹，", "文件名带 kitport-backup。"]);
  expect(wrapText("新增 3 项：GitHub CLI、Zed 的设置、Obsidian 的设置", 44)).toEqual(["新增 3 项：GitHub CLI、Zed 的设置、", "Obsidian 的设置"]);
});

test("放得下时不折行", () => {
  expect(wrapText("清单没有变化", 12)).toEqual(["清单没有变化"]);
});

test("命令、网址、路径不拆开，比一行长也一样", () => {
  const url = "https://github.com/alice/a-very-long-repository-name";
  for (const whole of ["kp init --dry-run", url, "C:\\Users\\demo\\Documents\\MDFiles"]) {
    for (const w of [20, 30, 40]) expect(wrapText(`第一次使用时，请先运行或者打开 ${whole}，再继续下一步。`, w).filter((l) => l.includes(whole))).toHaveLength(1);
  }
});

test("任何宽度下：不丢字，不超宽，行首没有句号逗号，行尾没有左括号", () => {
  const text = "账号下没有找到清单（也可能是没有权限读取它）。第一次使用时，请先保存「软件」和「设置」，然后再到其他电脑上同步；已经装好的会自动跳过。";
  for (let w = 16; w < 90; w++) {
    const lines = wrapText(text, w);
    expect(lines.join("")).toBe(text);
    for (const l of lines) {
      expect(width(l)).toBeLessThanOrEqual(w);
      expect(l).not.toMatch(/^[，。；、）」]|[（「]$/);
    }
  }
});
