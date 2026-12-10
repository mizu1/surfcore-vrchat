param(
  [ValidateSet('vrchat', 'screen')] [string]$Target = 'vrchat',
  [string]$OutDir = '',
  [int]$MaxWidth = 1280,
  [ValidateSet('jpeg', 'png')] [string]$Format = 'jpeg',
  [int]$Quality = 82,
  [switch]$RequireForeground
)
# VRChat 截图器（Windows PowerShell 5.1）。
#
# 由 plugins/surfcore/lib/vrchat.js 以 -File 方式调用；stdout 只输出一行 JSON。
# 为什么用 PowerShell 而不是 Node 原生模块：仓库不引原生依赖（node-gyp / N-API 会把
# 安装门槛和崩溃面一起抬高），而 DSH 本来就在 Windows 上运行。
#
# 成功：{"ok":true,"target":"vrchat","path":"...","mimeType":"image/jpeg",...}
# 失败：{"ok":false,"code":"vrchat.not-running","error":"可操作的提示"}，exit 2
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class VrcCaptureWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
}
"@
[VrcCaptureWin32]::SetProcessDPIAware() | Out-Null

function Fail([string]$message, [string]$code) {
  $payload = [ordered]@{ ok = $false; code = $code; error = $message }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
  exit 2
}

function Find-VrchatWindow {
  $proc = Get-Process -Name VRChat -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $proc) { return $null }
  return $proc
}

try {
  $pidValue = 0
  $hwnd = [IntPtr]::Zero
  $width = 0
  $height = 0
  $left = 0
  $top = 0

  if ($Target -eq 'screen') {
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $left = $bounds.Left
    $top = $bounds.Top
    $width = $bounds.Width
    $height = $bounds.Height
    if ($width -le 0 -or $height -le 0) { Fail '屏幕尺寸无效' 'screen.bounds' }
  } else {
    $proc = Find-VrchatWindow
    if (-not $proc) { Fail '找不到 VRChat 窗口（游戏未启动？）' 'vrchat.not-running' }
    $pidValue = [int]$proc.Id
    $hwnd = [IntPtr]$proc.MainWindowHandle
    if ([VrcCaptureWin32]::IsIconic($hwnd)) { Fail 'VRChat 窗口已最小化，先切回游戏' 'vrchat.minimized' }
    if ($RequireForeground -and [VrcCaptureWin32]::GetForegroundWindow() -ne $hwnd) {
      Fail 'VRChat 不在前台；先切到游戏窗口再截图' 'vrchat.not-foreground'
    }
    $rect = New-Object VrcCaptureWin32+RECT
    if (-not [VrcCaptureWin32]::GetClientRect($hwnd, [ref]$rect)) { Fail 'GetClientRect 失败' 'vrchat.rect' }
    $point = New-Object VrcCaptureWin32+POINT
    $point.X = 0
    $point.Y = 0
    if (-not [VrcCaptureWin32]::ClientToScreen($hwnd, [ref]$point)) { Fail 'ClientToScreen 失败' 'vrchat.origin' }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    $left = $point.X
    $top = $point.Y
    if ($width -le 0 -or $height -le 0) { Fail 'VRChat 客户区尺寸无效' 'vrchat.bounds' }
  }

  $bitmap = New-Object System.Drawing.Bitmap($width, $height)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.CopyFromScreen($left, $top, 0, 0, (New-Object System.Drawing.Size($width, $height)), [System.Drawing.CopyPixelOperation]::SourceCopy)
  } finally {
    $graphics.Dispose()
  }

  $final = $bitmap
  $finalWidth = $width
  $finalHeight = $height
  try {
    if ($MaxWidth -gt 0 -and $width -gt $MaxWidth) {
      $finalWidth = $MaxWidth
      $finalHeight = [int][Math]::Round($height * $MaxWidth / $width)
      $resized = New-Object System.Drawing.Bitmap($finalWidth, $finalHeight)
      $g2 = [System.Drawing.Graphics]::FromImage($resized)
      try {
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g2.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g2.DrawImage($bitmap, 0, 0, $finalWidth, $finalHeight)
      } finally {
        $g2.Dispose()
      }
      $final = $resized
    }

    if ([string]::IsNullOrWhiteSpace($OutDir)) { $OutDir = $env:TEMP }
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd_HHmmss_fff'
    $ext = if ($Format -eq 'png') { 'png' } else { 'jpg' }
    $path = Join-Path $OutDir ('vrchat_' + $Target + '_' + $stamp + '.' + $ext)
    if ($Format -eq 'png') {
      $final.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
      $mime = 'image/png'
    } else {
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      if (-not $codec) { Fail '系统缺少 JPEG 编码器' 'capture.jpeg-codec' }
      $clamped = [Math]::Max(30, [Math]::Min(95, $Quality))
      $params = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [int64]$clamped)
      try { $final.Save($path, $codec, $params) } finally { $params.Dispose() }
      $mime = 'image/jpeg'
    }
  } finally {
    if ($final -ne $bitmap) { $final.Dispose() }
    $bitmap.Dispose()
  }

  $size = (Get-Item -LiteralPath $path).Length
  $payload = [ordered]@{
    ok = $true
    target = $Target
    path = $path
    mimeType = $mime
    width = $finalWidth
    height = $finalHeight
    sourceWidth = $width
    sourceHeight = $height
    bytes = $size
    pid = $pidValue
    foreground = ($Target -eq 'screen') -or ([VrcCaptureWin32]::GetForegroundWindow() -eq $hwnd)
    capturedAt = (Get-Date).ToString('o')
  }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
  exit 0
} catch {
  Fail ([string]$_.Exception.Message) 'capture.failed'
}
