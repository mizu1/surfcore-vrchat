param(
  [int]$ParentPid = 0,
  [int]$PollMs = 500,
  [int]$ProcessEveryMs = 1000,
  [string]$Key = 'P'
)
# VRChat 进程/前台/热键监视器（Windows PowerShell 5.1 + WinForms 消息循环）。
#
# 由 plugins/surfcore/lib/vrchat.js 常驻拉起；stdout 一行一个 JSON 事件：
#   {"type":"hello","version":2,"key":"P","mode":"hotkey"}
#   {"type":"process","event":"start","pid":1234,"hwnd":123456}
#   {"type":"process","event":"exit","pid":1234}
#   {"type":"foreground","pid":1234,"foreground":true}
#   {"type":"hotkey","key":"P","pid":1234}
#   {"type":"error","code":"hotkey.register-failed","error":"..."}
#   {"type":"bye"}
#
# 为什么用 RegisterHotKey 而不是 GetAsyncKeyState：
#   2026-11-08 真机截图里，按 P 时 VRChat 自己的表情菜单被打开了 —— 说明 P 在游戏里也有绑定。
#   GetAsyncKeyState 只是“偷看”，按键仍会传给游戏；RegisterHotKey 会把 P 截获（游戏收不到），
#   这样按 P 只会触发截图，不会同时打开游戏菜单。
#   只在 VRChat 位于前台时注册、离开前台立刻注销：这样在别的程序里打字母 P 不受影响。
#   代价：VRChat 前台时 P 被截获，不能在 VRChat 的文本框里打字母 P；需要时把 hotkey.key 改掉。
#
# 父进程消失时自己退出；退出前注销热键，避免留下全局热键。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public static class VrcWatchWin32 {
  [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
public sealed class VrcWatchHotKeyFilter : IMessageFilter {
  public event EventHandler Pressed;
  public bool PreFilterMessage(ref Message m) {
    if (m.Msg == 0x0312) {
      var handler = Pressed;
      if (handler != null) handler(null, EventArgs.Empty);
      return true;
    }
    return false;
  }
}
"@ -ReferencedAssemblies System.Windows.Forms

function Emit([string]$line) {
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

function Find-Vrchat {
  $list = @(Get-Process -Name VRChat -ErrorAction SilentlyContinue)
  if ($list.Count -eq 0) { return $null }
  # 优先带主窗口的那个；但窗口句柄短暂为 0（全屏切换/加载中）时仍算“进程在”，
  # 否则会把一次全屏切换误判成 exit + start，凭空多开一条会话。
  $withWindow = $list | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($withWindow) { return $withWindow }
  return $list | Select-Object -First 1
}

$keyName = $Key.ToUpperInvariant()
$vk = 0x50
if ($keyName.Length -eq 1) {
  $vk = [int][char]$keyName[0]
}

$script:lastPid = 0
$script:lastFg = $false
$script:registered = $false
$script:registerFailAt = 0
$script:nextProcessCheck = 0
$script:nextParentCheck = 0

function Stop-Watcher {
  try { $timer.Stop() } catch {}
  if ($script:registered) {
    [void][VrcWatchWin32]::UnregisterHotKey([IntPtr]::Zero, 1)
    $script:registered = $false
  }
  [System.Windows.Forms.Application]::ExitThread()
}

function Update-Hotkey([bool]$foreground) {
  if ($foreground -and -not $script:registered) {
    $ok = [VrcWatchWin32]::RegisterHotKey([IntPtr]::Zero, 1, 0, $vk)
    if ($ok) {
      $script:registered = $true
      $script:registerFailAt = 0
    } else {
      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
      $now = [Environment]::TickCount
      if ($script:registerFailAt -eq 0 -or ($now - $script:registerFailAt) -gt 5000) {
        $script:registerFailAt = $now
        $msg = '注册 ' + $keyName + ' 热键失败（Win32 ' + $err + '）；可能已被其它程序占用'
        Emit ('{"type":"error","code":"hotkey.register-failed","error":"' + $msg + '"}')
      }
    }
  } elseif (-not $foreground -and $script:registered) {
    [void][VrcWatchWin32]::UnregisterHotKey([IntPtr]::Zero, 1)
    $script:registered = $false
  }
}

Emit ('{"type":"hello","version":2,"key":"' + $keyName + '","mode":"hotkey"}')

$filter = New-Object VrcWatchHotKeyFilter
$filter.add_Pressed({
  if ($script:lastPid -ne 0 -and $script:lastFg) {
    Emit ('{"type":"hotkey","key":"' + $keyName + '","pid":' + $script:lastPid + '}')
  }
})
[void][System.Windows.Forms.Application]::AddMessageFilter($filter)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(100, $PollMs)
$timer.add_Tick({
  $now = [Environment]::TickCount

  if ($ParentPid -gt 0 -and $now -ge $script:nextParentCheck) {
    $script:nextParentCheck = $now + 2000
    if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) {
      Stop-Watcher
      return
    }
  }

  if ($now -ge $script:nextProcessCheck) {
    $script:nextProcessCheck = $now + [Math]::Max(250, $ProcessEveryMs)
    $proc = Find-Vrchat
    if (-not $proc) {
      if ($script:lastPid -ne 0) {
        Emit ('{"type":"process","event":"exit","pid":' + $script:lastPid + '}')
        $script:lastPid = 0
        $script:lastFg = $false
        Update-Hotkey $false
      }
    } elseif ([int]$proc.Id -ne $script:lastPid) {
      if ($script:lastPid -ne 0) {
        Emit ('{"type":"process","event":"exit","pid":' + $script:lastPid + '}')
      }
      $script:lastPid = [int]$proc.Id
      Emit ('{"type":"process","event":"start","pid":' + $script:lastPid + ',"hwnd":' + [int64]$proc.MainWindowHandle + '}')
      $script:lastFg = $false
    }
  }

  if ($script:lastPid -ne 0) {
    $fgPid = [uint32]0
    $fgHandle = [VrcWatchWin32]::GetForegroundWindow()
    [void][VrcWatchWin32]::GetWindowThreadProcessId($fgHandle, [ref]$fgPid)
    $foreground = ([int]$fgPid -eq $script:lastPid)
    if ($foreground -ne $script:lastFg) {
      $script:lastFg = $foreground
      $value = if ($foreground) { 'true' } else { 'false' }
      Emit ('{"type":"foreground","pid":' + $script:lastPid + ',"foreground":' + $value + '}')
    }
    Update-Hotkey $foreground
  }
})
$timer.Start()

[System.Windows.Forms.Application]::Run()

Emit '{"type":"bye"}'
