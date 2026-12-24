# kitport
面向开发者的环境同步工具，Windows 和 macOS 通用：软件、运行环境版本、软件设置一起管。

- 个人：用 `kp sync` 保存一台电脑的软件和设置，再还原到另一台。
- 团队：新员工按团队清单一条命令装好规定版本，`kp check` 检查是否一致。

## 开始使用

```powershell
# Windows
irm https://kitport.kelvoid.com/install.ps1 | iex
```

装好后，两台电脑都只用一个命令：

```powershell
kp sync
```

1. 在平时用的电脑上运行，选「保存本机的软件和环境配置」。
2. 在另一台电脑上运行，选「还原到本机」。
3. 以后在哪台电脑上装了软件、改了设置，都运行 `kp sync`：在一页里看完要还原什么、保存什么，默认已经勾好，按回车就行。

保存的地方有两种，用法一样：

- **GitHub 私有仓库**：要登录，几台电脑之间不用自己传东西。
- **文件**：不用登录，用 U 盘或网盘把文件传到另一台电脑，适合不能登录 GitHub 的电脑。

第 3 步的「一页看完」从 0.4.0 开始有，正在开发，还没有在真机上验证。

目前能同步 Zed、Obsidian、Snipaste 的设置，以及 7-Zip 的右键菜单，只支持在 Windows 之间同步。有第二块硬盘时，可以选择软件装到哪里。macOS 的安装脚本已经写好，还没有在真机上验证。

保存时，会把从微软商店装的软件名称发给微软，用来查询安装用的 ID。

不想用了，运行 `kp uninstall` 卸载；装过的软件默认保留。

## 使用前提：依赖 GitHub

kitport 的安装、软件和运行环境的下载都依赖 GitHub，需要：

- 清单存到 GitHub 时，要有一个 GitHub 账号；存成文件时不用；
- 能稳定访问 `kitport.kelvoid.com`（安装脚本，托管在 GitHub Pages）、`github.com`、`api.github.com`、`release-assets.githubusercontent.com`（macOS 还需要 `ghcr.io`）。

kitport 每次开始前会先检查这些地址能否访问，访问不了就在改动电脑之前停止。目前不支持其他代码托管平台，也不提供国内镜像。

方案见 [docs/PLAN.md](docs/PLAN.md)；现在已经实现了什么，见 [docs/flows/new-user-status.md](docs/flows/new-user-status.md)。
