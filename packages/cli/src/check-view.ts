// kp check 在终端里的结果：分列对齐，先说哪里不一致，再说怎么处理。
import type { CheckDetails } from "@kitport/core";
import { bold, gray, green, padTo, paintLine, red, yellow } from "./screen.ts";
import { wrapText } from "./wrap.ts";
import { columnWidth } from "./views.ts";

export function checkLines(details: CheckDetails, columns: number): string[] {
  const { rows } = details;
  const nameCol = columnWidth(rows.map((r) => r.name));
  const wantedCol = rows.some((r) => r.wanted) ? columnWidth(rows.map((r) => r.wanted ?? "")) : 0;
  const indent = 4 + nameCol + wantedCol;
  // 说明太长时在自己这一列里换行；窗口太窄就不分列换行了
  const room = columns - 1 - indent;
  const table = rows.flatMap((r) => {
    const [first, ...rest] = room >= 16 ? wrapText(r.text, room) : [r.text];
    const mark = r.failed ? red("✗") : yellow("!");
    return [`  ${mark} ${padTo(r.name, nameCol)}${gray(padTo(r.wanted ?? "", wantedCol))}${first}`, ...rest.map((l) => " ".repeat(indent) + l)];
  });
  const fixes =
    details.fixes.length === 1
      ? [`  ${paintLine(details.fixes[0]!)}`]
      : details.fixes.length > 1
        ? [`  ${bold("怎么修")}`, ...details.fixes.map((t, i) => `  ${gray(`${i + 1}.`)} ${paintLine(t)}`)]
        : [];
  return [
    `  ${gray(`清单  ${details.source}`)}`,
    ...details.warnings.map((w) => `  ${yellow("!")} ${w}`),
    ...table,
    ...(details.unselectedText ? wrapText(details.unselectedText, columns - 5).map((l) => `    ${gray(l)}`) : []),
    ...(details.okText ? [`  ${green("✓")} ${details.okText}`] : []),
    ...(details.emptyText ? [`  ${details.emptyText}`] : []),
    ...(fixes.length > 0 ? ["", ...fixes] : []),
  ];
}
