import { describe, expect, test } from "bun:test";
import { classifyBrew, classifyStore, classifyWindows } from "../src/index.ts";

// 用例取自 M0 在一台 Windows 11 上的实机扫描结果（只保留通用软件名）
describe("classifyWindows", () => {
  test.each([
    // 运行库、系统组件 → 隐藏
    [{ wingetId: "Microsoft.VCRedist.2015+.x64" }, "hide"],
    [{ wingetId: "Microsoft.WindowsAppRuntime.1.8" }, "hide"],
    [{ wingetId: "Microsoft.DotNet.DesktopRuntime.8" }, "hide"],
    [{ wingetId: "MSIX\\Microsoft.AV1VideoExtension_2.0.35.0_x64__8wekyb3d8bbwe" }, "hide"],
    [{ name: "Microsoft Visual C++ 2022 X64 Minimum Runtime - 14.50.35719" }, "hide"],
    [{ name: "Microsoft Edge WebView2 Runtime" }, "hide"],
    [{ name: "Lenovo Vantage Service" }, "hide"],
    [{ name: "Python 3.12.10 Core Interpreter (64-bit)", systemComponent: true }, "hide"],
    // 公司统一安装的、随 Microsoft 365 带来的 → 默认不列，可以勾选
    [{ wingetId: "Microsoft.Teams" }, "optional"],
    [{ wingetId: "Google.GoogleDrive" }, "optional"],
    // 运行环境 → 交给 mise
    [{ wingetId: "Azul.Zulu.21.JDK" }, "runtime"],
    [{ wingetId: "Python.Python.3.12" }, "runtime"],
    [{ wingetId: "Python.Launcher" }, "runtime"],
    [{ name: "NVM for Windows 1.2.2" }, "runtime"],
    // 普通软件 → 显示
    [{ wingetId: "Git.Git" }, "show"],
    [{ wingetId: "ZedIndustries.Zed" }, "show"],
    [{ wingetId: "Obsidian.Obsidian" }, "show"],
    [{ name: "7-Zip 26.06 (x64)" }, "show"],
  ] as const)("%o → %s", (item, expected) => {
    expect(classifyWindows(item)).toBe(expected);
  });
});

test("商店软件按包名、Homebrew 按名称过滤", () => {
  expect(classifyStore("KeeperSecurityInc.KeeperPasswordManager", "Keeper")).toBe("optional");
  expect(classifyStore("Microsoft.MicrosoftJournal", "Journal")).toBe("optional");
  expect(classifyStore("Microsoft.WindowsCalculator", "計算器")).toBe("hide");
  expect(classifyStore("Microsoft.WindowsTerminal", "Terminal")).toBe("show");
  expect(classifyBrew("cask", "google-drive")).toBe("optional");
  expect(classifyBrew("brew", "python@3.13")).toBe("runtime");
  expect(classifyBrew("cask", "zed")).toBe("show");
});
