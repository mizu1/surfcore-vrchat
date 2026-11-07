param(
  [int]$ParentPid = 0,
  [int]$PollMs = 50,
  [int]$ProcessEveryMs = 1000,
  [string]$Key = 'P'
)
# VRChat 进程/前台/热键监视器（Windows PowerShell 5.1）。
#
# 由 plugins/surfcore/lib/vrchat.js 常驻拉起；stdout 一行一个 JSON 事件：
#   {"type":"hello","version":1,"key":"P"}
#   {"type":"process","event":"start","pid":1234,"hwnd":123456}
#   {"type":"process","event":"exit","pid":1234}
#   {"type":"foreground","pid":1234,"foreground":true}
#   {"type":"hotkey","key":"P","pid":1234}
#   {"type":"bye"}
#
# 为什么把三件事放在同一个脚本：
#   每 50ms 启一次 PowerShell 去查键位会把 CPU 吃满；一个常驻脚本用 GetAsyncKeyState
#   轮询即可，进程检测降频到 1 秒。父进程消失时自己退出，避免留下孤儿进程。
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class VrcWatchWin32 {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[VrcWatchWin32]::SetProcessDPIAware() | Out-Null

function Emit([string]$line) {
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

$keyName = $Key.ToUpperInvariant()
$vk = 0x50
if ($keyName.Length -eq 1) {
  $vk = [int][char]$keyName[0]
}

Emit ('{"type":"hello","version":1,"key":"' + $keyName + '"}')

$lastPid = 0
$lastFg = $false
$keyDown = $false
$nextProcessCheck = 0
$nextParentCheck = 0

while ($true) {
  $now = [Environment]::TickCount
  if ($ParentPid -gt 0 -and $now -ge $nextParentCheck) {
    $nextParentCheck = $now + 2000
    $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
    if (-not $parent) { break }
  }

  if ($now -ge $nextProcessCheck) {
    $nextProcessCheck = $now + [Math]::Max(250, $ProcessEveryMs)
    $proc = Get-Process -Name VRChat -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $proc) {
      if ($lastPid -ne 0) {
        Emit ('{"type":"process","event":"exit","pid":' + $lastPid + '}')
        $lastPid = 0
        $lastFg = $false
        $keyDown = $false
      }
    } elseif ([int]$proc.Id -ne $lastPid) {
      if ($lastPid -ne 0) {
        Emit ('{"type":"process","event":"exit","pid":' + $lastPid + '}')
      }
      $lastPid = [int]$proc.Id
      Emit ('{"type":"process","event":"start","pid":' + $lastPid + ',"hwnd":' + [int64]$proc.MainWindowHandle + '}')
      $lastFg = $false
      $keyDown = $false
    }
  }

  if ($lastPid -ne 0) {
    $fgPid = [uint32]0
    $fgHandle = [VrcWatchWin32]::GetForegroundWindow()
    [void][VrcWatchWin32]::GetWindowThreadProcessId($fgHandle, [ref]$fgPid)
    $foreground = ([int]$fgPid -eq $lastPid)
    if ($foreground -ne $lastFg) {
      $lastFg = $foreground
      $value = if ($foreground) { 'true' } else { 'false' }
      Emit ('{"type":"foreground","pid":' + $lastPid + ',"foreground":' + $value + '}')
    }
    $down = (([VrcWatchWin32]::GetAsyncKeyState($vk) -band 0x8000) -ne 0)
    if ($down -and -not $keyDown -and $foreground) {
      Emit ('{"type":"hotkey","key":"' + $keyName + '","pid":' + $lastPid + '}')
    }
    $keyDown = $down
  }

  Start-Sleep -Milliseconds ([Math]::Max(10, $PollMs))
}

Emit '{"type":"bye"}'
