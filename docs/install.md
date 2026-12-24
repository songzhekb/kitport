# 安装与升级（M1 第 8 项）

> 对应 [PLAN.md](PLAN.md)「安装 kp」一行和 [new-user.md](flows/new-user.md) 第 ① 步。发布流程（第 9 项）按本文的「发布文件约定」上传文件。

## 用户看到的

```powershell
# Windows
irm https://kitport.kelvoid.com/install.ps1 | iex
```
```bash
# macOS
curl -fsSL https://kitport.kelvoid.com/install.sh | sh
```

- 不需要管理员权限，全部装在用户目录。
- **不在电脑上放我们自己编译的 exe**：只放有官方签名的 Bun 运行时、kp 的 JS 文件和一个启动脚本（M0 实测：自己编译的 exe 会被公司电脑拦截）。
- Bun 运行时**不加进 PATH**，不会和用户自己装的 Bun / Node 冲突。
- 结束时不提问，只显示下一步命令（`kp sync`）。
- 升级 kp 程序本身：`kp update`（不影响清单和已装的软件）。有新版本时，`kp apply`、`kp check` 结束后会提示一行；每天最多联网查一次，查不到不报错，脚本和 CI 里不查。

## 装在哪里

```
~/.kitport/                     （Windows：%USERPROFILE%\.kitport）
  runtime/bun(.exe)             Bun 运行时（官方签名），版本由发布文件决定
  lib/kp.js                     kp 本体
  bin/kp.cmd 或 bin/kp          启动脚本：bun --use-system-ca kp.js 参数…
  backups/                      改用户 PATH / shell 配置前的备份（平时不自动删除，kp uninstall 时删除）；换掉清单文件前的备份 kitport-日期-时间.json（只留最近 1 份，0.4.5 起）
  init-draft.json               kp sync 勾选好但还没保存时，记着勾了哪些（保存后删除）
  synced-kit.json               上次保存或同步时的清单，用来分清是哪台电脑改的，只存在本机；清单存成文件时，还记着最近 10 个版本（0.4.0 起）
  logs/                         最近 10 次安装每一项的用时，只存在本机
  synced-settings.json          上次同步的软件设置，用来分清是本机改的还是清单改的，只存在本机
  state.json                    上次使用的清单地址、上次检查新版本的结果，以及 kitport 装过什么（kp reset 用）
```

- Windows 的启动脚本以 `(goto) 2>nul &` 开头：按 Ctrl+C 时直接结束，不会再问「终止批处理操作吗(Y/N)?」。`kp update` 只替换 `kp.js`，0.0.9 及以前装的要重新运行一次安装命令才会换成新的启动脚本。
- 启动脚本带 `--use-system-ca`：使用系统证书库，公司网络用自签名证书解密 HTTPS 时，只要证书装进了系统，kp 就能正常访问 GitHub（问题 3）。
- 只把 `~/.kitport/bin` 加进 PATH：
  - Windows：加到**用户** PATH 末尾。保留注册表类型（`REG_EXPAND_SZ`）和 `%变量%`，改之前把原值备份到 `backups/`，改完通知系统，并更新当前终端的 PATH（`irm | iex` 在当前会话里运行，所以能做到）。
  - macOS：在 `~/.zshrc` 末尾追加一行（带 `# added by kitport` 标记，重复运行不会重复追加）；装了 fish 时写 `~/.config/fish/conf.d/kitport.fish`。`curl | sh` 在子进程里运行，**改不了当前终端的 PATH**，结束时提示打开新终端，或直接用完整路径运行。

## 发布文件约定（第 9 项按这个上传）

每个 GitHub Release 上传 3 个文件；安装脚本和 `kp update` 默认从 `https://github.com/songzhekb/kitport/releases/latest/download/` 下载：

| 文件 | 内容 |
|---|---|
| `release.json` | `{"version": "0.1.0", "bun": "1.5.0"}`：kp 版本（和 `kp --version` 一致），以及这一版要用的 Bun 版本 |
| `kp.js` | `bun run build` 的产物，所有平台共用 |
| `SHASUMS256.txt` | 每行 `<sha256>  <文件名>`，至少包含 `kp.js` |

Bun 运行时从 Bun 官方发布下载（`https://github.com/oven-sh/bun/releases/download/bun-v<版本>/<文件>.zip`），用官方同目录下的 `SHASUMS256.txt` 校验。下载的文件：

| 系统 | 文件 |
|---|---|
| Windows x64（ARM64 也用它，系统自带 x64 模拟） | `bun-windows-x64-baseline.zip` |
| macOS Apple 芯片 | `bun-darwin-aarch64.zip` |
| macOS Intel | `bun-darwin-x64-baseline.zip` |

用 `baseline` 版：不要求 CPU 支持 AVX2，老电脑和虚拟机上也能运行；kp 是命令行工具，对性能不敏感。

**所有下载都校验 SHA256**，对不上就停止，不会写入任何文件。

### 首次启用 GitHub Pages（一次性，按顺序做）

1. **合并发布流程之前**：仓库 Settings → Pages，把 Source 设为 **GitHub Actions**。没开启时 `pages.yml` 会失败；已经失败的话，开启后在 Actions 页手动重新运行即可。
2. 在 `kelvoid.com` 的 DNS 添加 CNAME：`kitport` → `songzhekb.github.io`。
3. 仓库 Settings → Pages，在 **Custom domain** 填 `kitport.kelvoid.com` 并保存。用 GitHub Actions 部署时，产物里的 `CNAME` 文件不会让域名生效，必须在这里填。
4. 等 DNS 检查通过、证书签发后，勾选 **Enforce HTTPS**。

安装命令都写 `https://`：下载后直接执行的脚本，不能让第一次请求走明文 HTTP。

### 发版操作步骤（第 9 项）

1. 在 `packages/core/src/index.ts` 更新 `VERSION`（如需升级 Bun，同时更新 `scripts/build-release.ts` 中的 `TARGET_BUN_VERSION` 和 `.github/workflows/*.yml` 的 `bun-version`，测试会检查是否一致），提交并合并到 `main`。
2. 打标签并推送：`git tag v0.1.0 && git push origin v0.1.0`。`release.yml` 会跑测试、校验标签与 `VERSION` 一致、打包并发布 GitHub Release（上传 `kp.js`、`release.json`、`SHASUMS256.txt`）。

安装脚本不跟着标签走：`install/` 有改动合并到 `main` 时，`pages.yml` 自动部署 `install.ps1`（纯 ASCII）、`install.sh` 和 `index.html`。第一个 Release 发布之前，安装脚本会因为下载不到 `release.json` 而停止。

## 安装脚本做什么

1. 读 `release.json`，确定 kp 和 Bun 的版本。
2. Bun：`runtime/` 里已经是这个版本就跳过；否则下载、校验、解压，替换 `runtime/bun`。
   - Windows 上用系统自带的 `tar.exe` 解压，比 `Expand-Archive` 快约 1 秒；没有 `tar.exe`、解压失败或没解出 `bun.exe` 时改用 `Expand-Archive`。
   - Windows 上再用系统自带的 `compact /c /exe:xpress16k` 压缩 `bun.exe`：硬盘占用从约 155 MB 降到约 91 MB，多用不到 1 秒；下载量不变（约 78 MB）。不用 LZX：能降到约 76 MB，但要多等约 3 秒。跳过下载时也会压缩，所以以前装的重新运行一次安装命令就行。压缩失败不影响安装。
   - 2026-12-24 在一台公司电脑上实测：平时启动不变（约 460 毫秒），压缩后第一次启动可能慢 0～0.5 秒（几次测试结果不一致），文件内容和签名不变。重启后的启动时间还没测。
3. kp：下载 `kp.js`、校验，先写临时文件再替换 `lib/kp.js`（中途失败不会留下半个文件）。
4. 写启动脚本。
5. 把 `bin/` 加进 PATH（已经在 PATH 里就跳过）。
6. 显示「✓ 安装完成」和下一步命令。下载时在同一行显示正在做什么，样式和 kp 一致。

重复运行就是升级或修复：已经对的步骤自动跳过。

## `kp update`

1. 确认当前的 kp 是安装脚本装的（`lib/kp.js` 在 `~/.kitport` 这种结构里）；从源码运行时说明不能自升级。
2. 读最新的 `release.json`；已经是最新版本就说明后结束。
3. 新版本要换 Bun 版本时：**不在运行中替换运行时**（Windows 上正在运行的 `bun.exe` 不能被覆盖），提示重新运行安装命令。
4. 否则下载 `kp.js`、校验 SHA256，先写临时文件再替换 `lib/kp.js`。

## 卸载

```
kp uninstall
```

- 默认只卸载 kp 本身：去掉 PATH 里 kp 的那一条，删除 `~/.kitport` 里 kp 建的文件。装过的软件和开发环境不依赖 kp，可以照常使用；mise、它的 PATH 和位置、软件设置、用户的清单都不动。
- 选「连同 kp 装的软件」时，接着勾选要删除哪些（和 `kp reset` 同一页）。有没删掉的就保留 kp 和记录，处理好后可以再运行一次。
- `--yes` 不提问，只卸载 kp。
- `~/.kitport` 里不是 kp 建的文件会留着，并告诉用户。PATH 的旧备份会一起删掉；`backups/` 里软件设置的备份（`.reg`）和清单的备份（`kitport-日期-时间.json`）是用户的内容，留着。
- 用 `KITPORT_HOME` 装到别的文件夹时，那里只删 kp 自己的文件。
- 以后重新安装时，kp 当作第一次使用，不再知道以前装过什么。

kp 运行不了时，在 PowerShell 里运行（效果和只卸载 kp 一样）：

```powershell
irm https://kitport.kelvoid.com/uninstall.ps1 | iex
```

macOS 上 kp 运行不了时：删掉 `~/.zshrc` 里包含 `.kitport/bin` 的那一行（用 fish 时删除 `~/.config/fish/conf.d/kitport.fish`），再删除 `~/.kitport`。

## 清空测试环境（`kp reset`）

想从头再测一遍时用，删除后不能撤销：

1. 用 ↑↓ 移动、空格勾选要删除的内容。默认只勾选 kitport 装的，其他已有的要自己勾选。
2. 按回车，看一遍要删什么，再输入 `yes` 开始删除，输入 `no` 返回勾选页。删 mise 时会把用户 PATH 恢复原样。

在勾选页按 `q` 取消。输出不是终端，或设置了 `TERM=dumb` 时，改用编号选择：输入 `yes` 删除 kitport 装的全部内容，输入编号（如 `1 3`、`2-4`）只删选中的。

- v0.0.2 及以前没有记录装过什么，那时装的会列在「其他已有的」里，要自己选中才会删除。
- 会恢复 kitport 调整过的 PATH 顺序（见 PLAN.md「Windows 自带的假 python」）。
- Windows 上先静默卸载软件；因为需要管理员权限而失败时（1603、1730），改用会弹出授权窗口的方式再试一次。
- 不会删除 kp 本身、备份和 nvm 等版本管理器。软件的个人设置是否保留由各软件的卸载程序决定。

## 在模拟电脑上测试（`bun run demo`）

改界面或流程时，不用发版，也不用真的安装：

```
bun run demo new
```

进入后输入 `apply`、`check`、`reset`，`exit` 退出。kp 的画面和按键都是真的，电脑是内存里的，不会安装或删除任何东西；退出后重新开始。

| 场景 | 模拟的情况 |
|---|---|
| `new` | 全新电脑（默认） |
| `nvm` | 已经用 nvm 装了 node 20 |
| `fail` | 安装 jq 时失败 |
| `store-python` | Windows 自带的假 python 排在前面 |

测不出 winget、mise 的真实行为、管理员授权窗口和 GitHub 登录，这些仍要在真机上测。加场景：改 `scripts/demo.ts` 的 `SCENARIOS`。

## 测试用的环境变量

只用于开发测试（在临时目录里装一遍，不改动真实的 PATH）：

| 变量 | 作用 |
|---|---|
| `KITPORT_HOME` | 安装位置，默认 `~/.kitport` |
| `KITPORT_DOWNLOAD_BASE` | kp 发布文件的下载地址 |
| `KITPORT_BUN_BASE` | Bun 发布文件的下载地址，默认 `https://github.com/oven-sh/bun/releases/download` |
| `KITPORT_NO_MODIFY_PATH=1` | 不修改 PATH 和 shell 配置 |
| `KITPORT_ENV_KEY` | （Windows）改写哪个注册表键里的 Path，默认 `HKCU:\Environment`；测试时指向临时键 |
| `KITPORT_OS` / `KITPORT_ARCH` | （install.sh）覆盖系统和 CPU 识别 |

## 待验证（真机）

- 公司网络下 `--use-system-ca` 是否有效。
- GitHub Pages 返回 `.ps1` 的文件类型；为防止 `irm` 按错误编码解码中文，发布的 `install.ps1` 只含 ASCII，中文提示在运行时从 UTF-8 解码（见 `scripts/build-installer.ts`）。
