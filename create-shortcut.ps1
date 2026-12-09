# ติดตั้งทางลัด "Accounting" (ไอคอนโลโก้) บนเดสก์ท็อป — เรียกจาก ติดตั้งทางลัด.bat
# ทางลัดจะเรียกไฟล์นี้อีกครั้งด้วย -Run เพื่อรัน web server ในเครื่อง (http://localhost:8765)
# แล้วเปิดแอปในหน้าต่าง Edge/Chrome (ES Modules เปิดแบบ file:// ไม่ได้ จึงต้องมี server)
param([switch]$Run, [switch]$NoBrowser, [int]$Port = 8765)

$root = $PSScriptRoot.TrimEnd('\')

if (-not $Run) {
  $shell = New-Object -ComObject WScript.Shell
  $path = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Accounting.lnk'
  $shortcut = $shell.CreateShortcut($path)
  $shortcut.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Run"
  $shortcut.WorkingDirectory = $root
  $shortcut.IconLocation = "$root\src\assets\app-icon.ico,0"
  $shortcut.WindowStyle = 7
  $shortcut.Description = 'ระบบบัญชีคู่'
  $shortcut.Save()
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show("สร้างทางลัด Accounting บนเดสก์ท็อปเรียบร้อยแล้ว", 'ติดตั้งทางลัด')
  return
}

# ---------- -Run: รัน server แล้วเปิดแอป ----------
function Open-App {
  if ($NoBrowser) { return }
  $browser = @(
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList "--app=$startUrl", "--start-maximized", "--window-position=0,0", "--window-size=1920,1080"
  } else {
    Start-Process $startUrl
  }

  # เบราว์เซอร์บางรุ่นไม่รับ --start-maximized กับหน้าต่างที่มีอยู่แล้ว
  # ใช้ Win32 API ยืนยันการขยายหน้าต่างบัญชีให้เต็มจอ
  Start-Sleep -Milliseconds 1800
  if (-not ('Accounting.WindowApi' -as [type])) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AccountingWindowApi {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
'@
  }

  for ($attempt = 0; $attempt -lt 5; $attempt++) {
    $browserProcessIds = @{}
    foreach ($browserProcess in Get-Process chrome,msedge -ErrorAction SilentlyContinue) {
      $browserProcessIds[$browserProcess.Id] = $true
    }
    $callback = [AccountingWindowApi+EnumWindowsProc] {
      param($windowHandle, $unusedParameter)
      if ([AccountingWindowApi]::IsWindowVisible($windowHandle)) {
        $processId = [uint32]0
        [void][AccountingWindowApi]::GetWindowThreadProcessId($windowHandle, [ref]$processId)
        if ($browserProcessIds.ContainsKey([int]$processId)) {
          [void][AccountingWindowApi]::ShowWindowAsync($windowHandle, 3)
        }
      }
      return $true
    }
    [AccountingWindowApi]::EnumWindows($callback, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 1200
  }
}

function Test-AppServer([int]$TestPort) {
  try {
    $request = [Net.HttpWebRequest]::Create("http://localhost:$TestPort/pages/dashboard/dashboard.html")
    $request.Timeout = 1500
    $request.ReadWriteTimeout = 1500
    $response = $request.GetResponse()
    $reader = New-Object IO.StreamReader($response.GetResponseStream())
    $html = $reader.ReadToEnd()
    $reader.Close()
    $response.Close()
    return $html.Contains('<title>แดชบอร์ด')
  } catch {
    return $false
  }
}

# ถ้าพอร์ตที่ใช้มีแอปตัวนี้อยู่แล้ว ให้เปิดหน้าต่างแอปอย่างเดียว
if (Test-AppServer $Port) {
  $baseUrl = "http://localhost:$Port/"
  $startUrl = "${baseUrl}pages/dashboard/dashboard.html"
  Open-App
  return
}

# เลือกพอร์ตว่างอัตโนมัติตอนพอร์ตเริ่มต้นถูกแอปหรือบริการอื่นยึดอยู่
$listener = $null
for ($candidate = $Port; $candidate -lt ($Port + 20); $candidate++) {
  $baseUrl = "http://localhost:$candidate/"
  $startUrl = "${baseUrl}pages/dashboard/dashboard.html"
  $candidateListener = New-Object Net.HttpListener
  $candidateListener.Prefixes.Add($baseUrl)
  try {
    $candidateListener.Start()
    $listener = $candidateListener
    $Port = $candidate
    break
  } catch {
    $candidateListener.Close()
  }
}

if (-not $listener) {
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show("ไม่สามารถเปิดระบบบัญชีได้เพราะไม่มีพอร์ตว่างระหว่าง $Port ถึง $($Port + 19)", 'Accounting')
  return
}

$mime = @{
  '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'; '.svg' = 'image/svg+xml'; '.png' = 'image/png'; '.jpg' = 'image/jpeg'
  '.ico' = 'image/x-icon'; '.woff2' = 'font/woff2'; '.csv' = 'text/csv; charset=utf-8'
}

Open-App

while ($listener.IsListening) {
  $context = $listener.GetContext()
  $response = $context.Response
  try {
    $relative = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath).TrimStart('/')
    if (-not $relative) { $relative = 'Accounting.html' }
    $file = [IO.Path]::GetFullPath((Join-Path $root $relative))
    if (-not $file.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
      $response.StatusCode = 404
    } else {
      $bytes = [IO.File]::ReadAllBytes($file)
      $type = $mime[[IO.Path]::GetExtension($file).ToLowerInvariant()]
      $response.ContentType = $(if ($type) { $type } else { 'application/octet-stream' })
      $response.Headers.Add('Cache-Control', 'no-cache')
      $response.ContentLength64 = $bytes.Length
      $response.OutputStream.Write($bytes, 0, $bytes.Length)
    }
  } catch {
    try { $response.StatusCode = 500 } catch { }
  } finally {
    $response.Close()
  }
}
