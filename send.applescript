use framework "Foundation"
use framework "ApplicationServices"
use scripting additions

on run
 set requestData to current application's NSFileHandle's fileHandleWithStandardInput()'s readDataToEndOfFile()
 set request to current application's NSJSONSerialization's JSONObjectWithData:requestData options:0 |error|:(missing value)
 if request is missing value then error "INVALID_SEND_REQUEST"
 set targetName to (request's objectForKey:"searchName") as text
 set messageText to (request's objectForKey:"text") as text
 if targetName is "" or messageText is "" then error "INVALID_SEND_REQUEST"
 if not (current application's AXIsProcessTrusted() as boolean) then error "ACCESSIBILITY_PERMISSION_REQUIRED"
 tell application id "com.tencent.WeWorkMac" to activate
 delay 0.5
 tell application "System Events"
  tell process "企业微信"
   set frontmost to true
   keystroke "1" using command down
   keystroke "f" using command down
   delay 0.3
   keystroke "a" using command down
   key code 51
   set the clipboard to targetName
   keystroke "v" using command down
   delay 1.5
   key code 36
   delay 1
   set titles to {}
   try
    set chat to splitter group 1 of splitter group 1 of window 1
    set edge to item 1 of (position of splitter 1 of chat as list)
    repeat with field in (text fields of chat)
     if item 1 of (position of field as list) > edge then set end of titles to (value of field as text)
    end repeat
    repeat with label in (static texts of chat)
     if item 1 of (position of label as list) > edge then set end of titles to (value of label as text)
    end repeat
   end try
   if titles does not contain targetName then error "LOCAL_SEND_TARGET_MISMATCH"
  end tell
 end tell
 set the clipboard to messageText
 tell application "System Events"
  tell process "企业微信"
   keystroke "a" using command down
   key code 51
   keystroke "v" using command down
   delay 0.4
   key code 36
  end tell
 end tell
 return "submitted"
end run
