# kitport 安装脚本（Windows）：irm https://kitport.kelvoid.com/install.ps1 | iex
# 这是源文件。发布的 dist/install.ps1 由 scripts/build-installer.ts 生成：去掉注释，
# 把单引号里的中文转成 Base64（irm 可能按错误的编码解码中文），保证文件只含 ASCII。
# 中文只能写在单引号字符串里，需要插值时用 -f。
# 说明见 docs/install.md。

& {
  Set-StrictMode -Version 2
  $ErrorActionPreference = 'Stop'
  # PowerShell 5.1 默认不启用 TLS 1.2，连不上 GitHub
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  # 5.1 的下载进度条会让下载慢几十倍
  $ProgressPreference = 'SilentlyContinue'

  function D([string]$b64) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) }
  # 样式和 kp 一致（packages/cli/src/screen.ts）：步骤下面是竖线，低饱和的颜色，正在做的事在同一行更新
  $esc = [string][char]27
  $vt = $false
  try { $vt = [bool]$Host.UI.SupportsVirtualTerminal -and -not [Console]::IsOutputRedirected } catch {}
  function Paint([string]$rgb, [string]$text) { if ($vt -and -not $env:NO_COLOR) { "$esc[38;2;${rgb}m$text$esc[39m" } else { $text } }
  function Gray([string]$text) { if ($vt -and -not $env:NO_COLOR) { "$esc[90m$text$esc[39m" } else { $text } }
  function Accent([string]$text) { Paint '122;162;214' $text }
  function Clear-Status { if ($vt) { Write-Host "`r$esc[2K" -NoNewline } }
  $ui = @{ Rail = $false }
  function Lead { if ($ui.Rail) { Gray '│' } else { ' ' } }
  function Step([string]$text, [string]$color) { Clear-Status; Write-Host ('{0} {1}' -f (Paint $color '•'), $text) }
  function Status([string]$text) { if ($vt) { Write-Host "`r$esc[2K$(Lead) $(Gray $text)" -NoNewline } else { Write-Host "$(Lead) $text" } }
  function Say([string]$text) { Clear-Status; if ($text) { Write-Host "$(Lead) $text" } elseif ($ui.Rail) { Write-Host (Lead) } else { Write-Host '' } }
  function Done([string]$text) { Say ('{0} {1}' -f (Paint '143;185;150' '✓'), $text) }
  function Bad([string]$text) { Say ('{0} {1}' -f (Paint '208;135;135' '✗'), $text) }
  function Fail([string]$text) {
    Bad $text
    Say '本机 PATH 没有被修改。处理好后重新运行安装命令即可。'
    throw 'kitport-install-failed'
  }

  $kpHome = if ($env:KITPORT_HOME) { $env:KITPORT_HOME } else { Join-Path $HOME '.kitport' }
  $downloadBase = if ($env:KITPORT_DOWNLOAD_BASE) { $env:KITPORT_DOWNLOAD_BASE.TrimEnd('/') } else { 'https://github.com/songzhekb/kitport/releases/latest/download' }
  $bunBase = if ($env:KITPORT_BUN_BASE) { $env:KITPORT_BUN_BASE.TrimEnd('/') } else { 'https://github.com/oven-sh/bun/releases/download' }
  $envKey = if ($env:KITPORT_ENV_KEY) { $env:KITPORT_ENV_KEY } else { 'HKCU:\Environment' }
  $modifyPath = $env:KITPORT_NO_MODIFY_PATH -ne '1'

  $binDir = Join-Path $kpHome 'bin'
  $libDir = Join-Path $kpHome 'lib'
  $runtimeDir = Join-Path $kpHome 'runtime'
  $backupDir = Join-Path $kpHome 'backups'
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('kitport-install-' + [Guid]::NewGuid().ToString('N'))

  function Get-Text([string]$url) {
    try {
      $res = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 60
    } catch {
      Fail ('下载失败：{0}（{1}）' -f $url, $_.Exception.Message)
    }
    # 按 UTF-8 解码，不依赖服务器返回的编码
    $bytes = $res.RawContentStream.ToArray()
    return [Text.Encoding]::UTF8.GetString($bytes)
  }

  function Get-File([string]$url, [string]$path) {
    try {
      Invoke-WebRequest -Uri $url -UseBasicParsing -OutFile $path -TimeoutSec 600
    } catch {
      Fail ('下载失败：{0}（{1}）' -f $url, $_.Exception.Message)
    }
  }

  function Find-Hash([string]$sums, [string]$name) {
    foreach ($line in ($sums -split "`r?`n")) {
      $parts = $line.Trim() -split '\s+'
      if ($parts.Count -ge 2 -and $parts[1].TrimStart('*') -eq $name) { return $parts[0].ToLower() }
    }
    Fail ('校验文件里没有 {0}，无法确认下载的文件是否完整' -f $name)
  }

  function Assert-Hash([string]$path, [string]$expected, [string]$name) {
    $actual = (Get-FileHash -Algorithm SHA256 -Path $path).Hash.ToLower()
    if ($actual -ne $expected) {
      Fail ('{0} 校验失败：下载的文件不完整或被替换了（应为 {1}，实际 {2}）' -f $name, $expected, $actual)
    }
  }

  # 用 Windows 自带的 XPRESS16K 压缩减少硬盘占用（约 155 MB → 91 MB；LZX 能到 76 MB，但要多等约 3 秒），文件内容和签名不变，运行时由系统在内存里解压。
  # 已经压缩过的会很快跳过；压缩不了（不是 NTFS、文件被独占打开等）不影响安装
  # 两个函数都把 $LASTEXITCODE 恢复成 0：脚本在用户的会话里运行，这里失败不算安装失败
  function Compress-Exe([string]$path) {
    $ErrorActionPreference = 'Continue'
    Status '正在压缩 Bun，减少硬盘占用…'
    try { & (Join-Path $env:SystemRoot 'System32\compact.exe') /c /exe:xpress16k /q $path 2>$null | Out-Null } catch {}
    $global:LASTEXITCODE = 0
  }

  # 解压出 bun.exe 并返回它的路径。先用 Windows 自带的 tar（比 Expand-Archive 快约 1 秒）；老系统没有 tar 或解压失败时用 Expand-Archive
  function Expand-Bun([string]$zip, [string]$dir) {
    $tarDir = Join-Path $dir 'tar'
    New-Item -ItemType Directory -Force -Path $tarDir | Out-Null
    # 5.1 在 Stop 下会把 tar 的普通警告当成错误，只在运行 tar 时改成 Continue
    $code = & {
      $ErrorActionPreference = 'Continue'
      try { & (Join-Path $env:SystemRoot 'System32\tar.exe') -xf $zip -C $tarDir 2>$null | Out-Null; $LASTEXITCODE } catch { 1 }
    }
    $global:LASTEXITCODE = 0
    $exe = if ($code -eq 0) { Get-ChildItem -Path $tarDir -Recurse -Filter 'bun.exe' | Select-Object -First 1 } else { $null }
    if (-not $exe) {
      $zipDir = Join-Path $dir 'zip'
      Expand-Archive -Path $zip -DestinationPath $zipDir -Force
      $exe = Get-ChildItem -Path $zipDir -Recurse -Filter 'bun.exe' | Select-Object -First 1
    }
    $exe
  }

  try {
    New-Item -ItemType Directory -Force -Path $tmp, $binDir, $libDir, $runtimeDir | Out-Null

    # 1. 读发布信息
    Step '安装 kp' '122;162;214'
    $ui.Rail = $true
    Status '正在读取版本信息…'
    $releaseText = Get-Text "$downloadBase/release.json"
    try { $release = $releaseText | ConvertFrom-Json } catch { Fail ('发布信息格式不对：{0}/release.json' -f $downloadBase) }
    $version = if ($release.PSObject.Properties['version']) { [string]$release.version } else { '' }
    $bunVersion = if ($release.PSObject.Properties['bun']) { [string]$release.bun } else { '' }
    if (-not $version -or -not $bunVersion) { Fail ('发布信息缺少 version 或 bun：{0}/release.json' -f $downloadBase) }

    # 2. Bun 运行时（已经是这个版本就跳过）
    $bunExe = Join-Path $runtimeDir 'bun.exe'
    $haveBun = $null
    if (Test-Path $bunExe) {
      try { $haveBun = (& $bunExe --version 2>$null | Select-Object -First 1) } catch { $haveBun = $null }
    }
    if ($haveBun -eq $bunVersion) {
      Compress-Exe $bunExe
      Done ('Bun       {0}' -f (Gray $bunVersion))
    } else {
      $zipName = 'bun-windows-x64-baseline.zip'
      $zipPath = Join-Path $tmp $zipName
      Status ('正在下载 Bun {0}（运行 kp 需要）…' -f $bunVersion)
      $sums = Get-Text "$bunBase/bun-v$bunVersion/SHASUMS256.txt"
      Get-File "$bunBase/bun-v$bunVersion/$zipName" $zipPath
      Assert-Hash $zipPath (Find-Hash $sums $zipName) $zipName
      $found = Expand-Bun $zipPath (Join-Path $tmp 'bun')
      if (-not $found) { Fail ('{0} 里没有 bun.exe' -f $zipName) }
      try {
        Copy-Item -Path $found.FullName -Destination $bunExe -Force
      } catch {
        Fail ('无法替换 {0}：kp 可能正在运行，请关掉正在运行的 kp 后重试' -f $bunExe)
      }
      Compress-Exe $bunExe
      Done ('Bun       {0}' -f (Gray $bunVersion))
    }

    # 3. kp.js：先写临时文件，校验通过后再替换
    Status ('正在下载 kitport {0}…' -f $version)
    $kpTmp = Join-Path $tmp 'kp.js'
    $kpSums = Get-Text "$downloadBase/SHASUMS256.txt"
    Get-File "$downloadBase/kp.js" $kpTmp
    Assert-Hash $kpTmp (Find-Hash $kpSums 'kp.js') 'kp.js'
    Move-Item -Path $kpTmp -Destination (Join-Path $libDir 'kp.js') -Force
    Done ('kitport   {0}' -f (Gray $version))

    # 4. 启动脚本：只是「运行时 kp.js 参数」，不是我们自己编译的 exe
    # 前面的 (goto) 让 cmd 先结束这个批处理再运行后面的命令，按 Ctrl+C 时不会再问「终止批处理操作吗」（npm 的启动脚本也这样做）
    $cmd = "@(goto) 2>nul & `"%~dp0..\runtime\bun.exe`" --use-system-ca `"%~dp0..\lib\kp.js`" %*`r`n"
    [IO.File]::WriteAllText((Join-Path $binDir 'kp.cmd'), $cmd, (New-Object Text.ASCIIEncoding))

    # 5. 把 bin 加到用户 PATH 末尾（保留注册表类型和 %变量%，改前备份）
    $backup = $null
    if ($modifyPath) {
      if (-not (Test-Path $envKey)) { New-Item -Path $envKey -Force | Out-Null }
      $key = Get-Item -Path $envKey
      $old = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
      $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
      if ($kind -ne [Microsoft.Win32.RegistryValueKind]::String -and $kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) {
        Fail ('用户 PATH 的注册表类型是 {0}，kitport 不敢修改。请手动把 {1} 加进 PATH' -f $kind, $binDir)
      }
      $norm = { param($p) ([Environment]::ExpandEnvironmentVariables($p.Trim().Trim('"'))).TrimEnd('\', '/').ToLower() }
      $target = & $norm $binDir
      $present = $false
      foreach ($entry in ($old -split ';')) { if ($entry.Trim() -and (& $norm $entry) -eq $target) { $present = $true } }
      if (-not $present) {
        New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $backup = Join-Path $backupDir "user-path-$stamp.txt"
        [IO.File]::WriteAllText($backup, "$kind`r`n$old", (New-Object Text.UTF8Encoding($false)))
        $new = if ($old.Trim()) { $old.TrimEnd(';') + ';' + $binDir } else { $binDir }
        $key.Dispose()
        $writable = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(($envKey -replace '^HKCU:\\', ''), $true)
        $writable.SetValue('Path', $new, $kind)
        $writable.Dispose()
        # 通知已打开的程序环境变量变了（新开的终端才能看到）。
        # 不用 Add-Type（会调用 csc.exe 生成临时未签名 DLL，公司电脑可能拦截）；删除一个不存在的变量即可广播 WM_SETTINGCHANGE
        if ($envKey -eq 'HKCU:\Environment') {
          try { [Environment]::SetEnvironmentVariable('KITPORT_SETTINGCHANGE', $null, 'User') } catch {}
        }
      }
      # 当前终端也能直接用（irm | iex 在当前会话里运行）
      $sessionHas = $false
      foreach ($entry in ($env:Path -split ';')) { if ($entry.Trim() -and (& $norm $entry) -eq $target) { $sessionHas = $true } }
      if (-not $sessionHas) { $env:Path = $env:Path.TrimEnd(';') + ';' + $binDir }
    }

    Say ''
    $ui.Rail = $false
    Step '安装完成' '143;185;150'
    if (-not $modifyPath) { Say ('没有修改 PATH，请用完整路径运行：{0}' -f (Join-Path $binDir 'kp.cmd')) }
    Say ''
    Say ('{0}   保存或还原软件和设置' -f (Accent 'kp sync'))
    if ($backup) {
      Say ''
      Say (Gray ('PATH 备份  {0}' -f $backupDir))
    }
  } catch {
    if ($_.Exception.Message -ne 'kitport-install-failed') {
      Bad ('安装失败：{0}' -f $_.Exception.Message)
    }
  } finally {
    if (Test-Path $tmp) { Remove-Item -Recurse -Force -Path $tmp -ErrorAction SilentlyContinue }
  }
}
