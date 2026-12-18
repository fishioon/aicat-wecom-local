use framework "Foundation"
use framework "AppKit"
use scripting additions

property wecomBundleID : "com.tencent.WeWorkMac"

on wecomFrontmost()
    set frontApp to current application's NSWorkspace's sharedWorkspace()'s frontmostApplication()
    if frontApp is missing value then return false
    set frontID to frontApp's bundleIdentifier()
    if frontID is missing value then return false
    return (frontID as text) is wecomBundleID
end wecomFrontmost

on ensureWeComFront()
    if not my wecomFrontmost() then error "LOCAL_SEND_WECOM_NOT_FRONTMOST"
end ensureWeComFront

on bringWeComFront()
    set apps to current application's NSRunningApplication's runningApplicationsWithBundleIdentifier:wecomBundleID
    if (apps's |count|()) is 0 then error "LOCAL_SEND_WECOM_NOT_RUNNING"
    tell application id wecomBundleID
        reopen
        activate
    end tell
    repeat 10 times
        delay 0.3
        if my wecomFrontmost() then return
    end repeat
    error "LOCAL_SEND_WECOM_NOT_FRONTMOST"
end bringWeComFront

set raw to current application's NSFileHandle's fileHandleWithStandardInput()'s readDataToEndOfFile()
set req to current application's NSJSONSerialization's JSONObjectWithData:raw options:0 |error|:(missing value)
set targetName to (req's objectForKey:"searchName") as text
set bodyText to ""
if (req's objectForKey:"text") is not missing value then set bodyText to (req's objectForKey:"text") as text
if targetName is "" then error "INVALID_SEND_REQUEST"
set filePath to req's objectForKey:"filePath"
set sendingFile to filePath is not missing value
if sendingFile then
    set filePath to filePath as text
    set fileURL to current application's NSURL's fileURLWithPath:filePath
end if

my bringWeComFront()
set the clipboard to targetName
delay 0.2
my ensureWeComFront()
tell application "System Events"
    keystroke "f" using command down
    delay 0.5
end tell
my ensureWeComFront()
tell application "System Events"
    keystroke "a" using command down
    keystroke "v" using command down
    delay 1
end tell
my ensureWeComFront()
tell application "System Events" to key code 36
delay 2
if sendingFile then
    set pasteboard to current application's NSPasteboard's generalPasteboard()
    pasteboard's clearContents()
    set wroteFile to pasteboard's writeObjects:{fileURL}
    if not (wroteFile as boolean) then error "LOCAL_SEND_FILE_CLIPBOARD_FAILED"
else if bodyText is not "" then
    set the clipboard to bodyText
end if
if sendingFile or bodyText is not "" then
    delay 0.5
    my ensureWeComFront()
    tell application "System Events"
        keystroke "a" using command down
        key code 51
        keystroke "v" using command down
        delay 1
    end tell
    my ensureWeComFront()
    tell application "System Events" to key code 36
end if
return "submitted"
