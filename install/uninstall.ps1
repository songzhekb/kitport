# kitport 卸载脚本（Windows）：irm https://kitport.kelvoid.com/uninstall.ps1 | iex
# kp 运行不了时用；平时用 kp uninstall。只删 kp 本身，装过的软件、mise 和它的 PATH 都不动。
# 和 install.ps1 一样由 scripts/build-installer.ts 转成纯 ASCII，中文只能写在单引号字符串里。

& {
  Set-StrictMode -Version 2
  $ErrorActionPreference = 'Stop'
  function D([string]$b64) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64)) }

  $kpHome = if ($env:KITPORT_HOME) { $env:KITPORT_HOME } else { Join-Path $HOME '.kitport' }
  $envKey = if ($env:KITPORT_ENV_KEY) { $env:KITPORT_ENV_KEY } else { 'HKCU:\Environment' }
  $binDir = Join-Path $kpHome 'bin'

  try {
    # 1. 从用户 PATH 里去掉 kp 的目录，其他内容、注册表类型和 %变量% 原样保留
    $norm = { param($p) ([Environment]::ExpandEnvironmentVariables($p.Trim().Trim('"'))).TrimEnd('\', '/').ToLower() }
    $target = & $norm $binDir
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(($envKey -replace '^HKCU:\\', ''), $true)
    if ($key -and ($key.GetValueNames() -contains 'Path')) {
      $old = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
      $new = @($old -split ';' | Where-Object { -not $_.Trim() -or (& $norm $_) -ne $target }) -join ';'
      if ($new -ne $old) {
        $key.SetValue('Path', $new, $key.GetValueKind('Path'))
        if ($envKey -eq 'HKCU:\Environment') {
          try { [Environment]::SetEnvironmentVariable('KITPORT_SETTINGCHANGE', $null, 'User') } catch {}
        }
      }
    }
    if ($key) { $key.Dispose() }

    # 2. 只删 kp 自己建的；别的可能是用户放的
    $own = Join-Path $HOME '.kitport'
    $isEmpty = { param($p) @(Get-ChildItem -LiteralPath $p -Force).Count -eq 0 }
    if ($env:KITPORT_HOME -and (& $norm $kpHome) -ne (& $norm $own)) {
      # 装到别处时，那里可能还有别的工具：只删 kp 的文件
      foreach ($f in @('bin\kp.cmd', 'lib\kp.js', 'runtime\bun.exe')) {
        $p = Join-Path $kpHome $f
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
      }
      foreach ($p in @((Join-Path $kpHome 'bin'), (Join-Path $kpHome 'lib'), (Join-Path $kpHome 'runtime'), $kpHome)) {
        if ((Test-Path -LiteralPath $p) -and (& $isEmpty $p)) { Remove-Item -LiteralPath $p -Force }
      }
    }
    if (Test-Path -LiteralPath $own) {
      # 软件设置的备份（.reg）和清单的备份是用户的内容，留着
      $backups = Join-Path $own 'backups'
      if (Test-Path -LiteralPath $backups) {
        Get-ChildItem -LiteralPath $backups -Force | Where-Object { -not $_.PSIsContainer -and $_.Extension -ne '.reg' -and $_.Name -notmatch '^kitport-\d{8}-\d{6}(-\d+)?\.json$' } | Remove-Item -Force
        if (& $isEmpty $backups) { Remove-Item -LiteralPath $backups -Force }
      }
      foreach ($item in @(Get-ChildItem -LiteralPath $own -Force)) {
        $mine = if ($item.PSIsContainer) { @('bin', 'lib', 'logs', 'runtime') -contains $item.Name }
          else { $item.Name -match '^(state|synced-kit|synced-settings|init-draft(-[a-z]+)?)\.(json|yaml)(\.tmp)?$' }
        if ($mine) { Remove-Item -LiteralPath $item.FullName -Recurse -Force }
      }
      if (& $isEmpty $own) { Remove-Item -LiteralPath $own -Force }
      else { Write-Host ('  还有文件留在 {0}，不需要的话可以自己删除。' -f $own) }
    }
    Write-Host '  ✓ 已卸载 kp'
  } catch {
    Write-Host ('  ✗ 没有卸载完：{0}' -f $_.Exception.Message)
    Write-Host '  关掉正在运行的 kp，再重新运行一次。'
  }
}
