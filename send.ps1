$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WeComWindow {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string type, string name);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int mode);
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
'@

function Confirm-Profile {
  try {
    $settings = [IO.Path]::Combine($request.profile.profiles, 'setting.json')
    $selection = ([IO.File]::ReadAllText($settings) | ConvertFrom-Json).CurrentProfile
    if (!$selection -or $selection -cne $request.profile.selection) { throw 'changed' }
  } catch { throw 'LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED' }
}

function Keys([string]$keys, [int]$delay = 120) {
  Confirm-Profile
  if ([WeComWindow]::GetForegroundWindow() -ne $window) { throw 'LOCAL_SEND_FOCUS_LOST' }
  [System.Windows.Forms.SendKeys]::SendWait($keys)
  Start-Sleep -Milliseconds $delay
}

function Paste([string]$value) {
  [System.Windows.Forms.Clipboard]::SetText($value)
  $script:sequence = [WeComWindow]::GetClipboardSequenceNumber()
  Keys '^v' 350
}

try {
  $request = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8).ReadToEnd() | ConvertFrom-Json
  if (!$request.searchName -or $request.searchName -match '[\r\n\x00]') { throw 'INVALID_SEND_REQUEST' }
  Confirm-Profile
  $window = [WeComWindow]::FindWindow('WeWorkWindow', [NullString]::Value)
  [uint32]$owner = 0
  [void][WeComWindow]::GetWindowThreadProcessId($window, [ref]$owner)
  if (!$owner -or (Get-Process -Id $owner).ProcessName -ne 'WXWork') { throw 'LOCAL_SEND_CLIENT_UNAVAILABLE' }
  [void][WeComWindow]::ShowWindowAsync($window, 9)
  [void][WeComWindow]::SetForegroundWindow($window)
  Start-Sleep -Milliseconds 400
  Keys '^f' 500
  $original = [System.Windows.Forms.Clipboard]::GetDataObject()
  if ($original) {
    $previous = [System.Windows.Forms.DataObject]::new()
    foreach ($format in $original.GetFormats($false)) {
      $data = $original.GetData($format, $false)
      if ($null -ne $data) { $previous.SetData($format, $false, $data) }
    }
  }
  Keys '^a'
  Paste $request.searchName
  Start-Sleep -Milliseconds 650
  if ([WeComWindow]::GetClipboardSequenceNumber() -ne $sequence) { throw 'LOCAL_SEND_CLIPBOARD_CHANGED' }
  Keys '{ENTER}' 1400
  if ($request.text -or $request.filePath) {
    Keys '^a'
    $before = [WeComWindow]::GetClipboardSequenceNumber()
    Keys '^c'
    $sequence = [WeComWindow]::GetClipboardSequenceNumber()
    if ($sequence -ne $before) { throw 'LOCAL_SEND_DRAFT_PRESENT' }
    if ($request.filePath) {
      $files = [Collections.Specialized.StringCollection]::new()
      [void]$files.Add($request.filePath)
      [System.Windows.Forms.Clipboard]::SetFileDropList($files)
      $sequence = [WeComWindow]::GetClipboardSequenceNumber()
      Keys '^v' 1000
    } else {
      Paste $request.text
    }
    if ([WeComWindow]::GetClipboardSequenceNumber() -ne $sequence) { throw 'LOCAL_SEND_CLIPBOARD_CHANGED' }
    Keys '{ENTER}'
  }
} catch {
  $code = $_.Exception.Message
  if ($code -cnotmatch '^(LOCAL_SEND_[A-Z_]+|LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED|INVALID_SEND_REQUEST)$') { $code = 'LOCAL_SEND_SCRIPT_FAILED' }
  [Console]::Error.WriteLine($code)
  exit 1
} finally {
  if ($sequence -and [WeComWindow]::GetClipboardSequenceNumber() -eq $sequence) {
    try {
      if ($previous) { [System.Windows.Forms.Clipboard]::SetDataObject($previous, $true) }
      else { [System.Windows.Forms.Clipboard]::Clear() }
    } catch {}
  }
}
