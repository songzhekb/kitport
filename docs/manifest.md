# 清单格式（schema_version: 1）

kitport 用一份 YAML 清单描述「这台电脑上应该有什么」。团队清单（`team.kit.yaml`）和个人清单（`my.kit.yaml`）用同一种格式。

> 格式与实现语言无关：以后换成 Go 也读同一种文件，用 `packages/core/test/fixtures/manifest/` 下的样例验证行为一致。

## 示例

```yaml
schema_version: 1

# 可选：继承另一份清单（个人清单继承团队清单）
extends: ./team.kit.yaml

# 软件：键是 kitport 内部 ID，值写各系统的安装方式
packages:
  git:       { winget: Git.Git, brew: git }
  gh:        { winget: GitHub.cli, brew: gh }
  zed:       { winget: ZedIndustries.Zed, cask: zed }
  obsidian:  { winget: Obsidian.Obsidian, cask: obsidian }
  powertoys: { winget: Microsoft.PowerToys }   # 只有 Windows 版

# 运行环境：交给 mise，固定版本；需要并存的多个版本写成列表
runtimes:
  node: "22.11.0"
  java: [zulu-17, zulu-21]
  python: "3.12"

# 命令行工具：mise 的「后端:名称」写法，值是版本
tools:
  "npm:@salesforce/cli": "2"
  "npm:pnpm": "9"
```

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema_version` | 是 | 目前只能是 `1` |
| `extends` | 否 | 继承的清单。写法：相对路径（`./team.kit.yaml`）或 `github:<owner>/<repo>`（可加 `/<路径>`，默认读仓库根目录的 `kit.yaml`）。命令行里可以直接写 `kp apply <owner>/<repo>` |
| `packages` | 否 | 软件。键：小写字母、数字、`-`，以字母或数字开头 |
| `packages.<id>.winget` | 至少写一个 | Windows：winget 包 ID |
| `packages.<id>.brew` | 至少写一个 | macOS：Homebrew formula（命令行软件） |
| `packages.<id>.cask` | 至少写一个 | macOS：Homebrew cask（图形界面软件）。`brew` 和 `cask` 不能同时写 |
| `runtimes` | 否 | 运行环境。键：mise 的工具名；值：版本字符串，或版本列表（多版本并存，第一个为默认） |
| `tools` | 否 | 命令行工具。键：`后端:名称`（如 `npm:pnpm`）；值：版本字符串 |

- 版本一律写成**字符串**（`"3.12"`），避免 YAML 把 `3.10` 读成数字 `3.1`。
- 版本写具体的版本号或版本前缀（`"22.11.0"`、`"22"`、`"zulu-21"`），本机版本以它开头就算一致；`latest` 表示装了任意版本即可。**不能用 `lts`、`stable` 这类别名**：别名会随时间指向不同版本，各台电脑装到的可能不一样，所以 kitport 读清单时会直接报错。
- 写了不认识的字段会报错，并提示最接近的正确写法（防止拼错后被悄悄忽略）。

## `extends` 合并规则

子清单（继承方）覆盖父清单（被继承方）：

| 部分 | 规则 |
|---|---|
| `packages` | 按 ID 合并；同一个 ID 两边都有时，**整条用子清单的** |
| `runtimes` | 按名称合并；同名时用子清单的版本 |
| `tools` | 按名称合并；同名时用子清单的版本 |

- 可以多层继承，最多 5 层；出现循环继承会报错。
- 合并结果里记录每一项来自哪份清单，方便 `kp check` 和计划页说明来源。
