use framework "Foundation"
use framework "AppKit"
use scripting additions

on confirmProfile(profile)
    try
        set settingsPath to (profile's objectForKey:"profiles")'s stringByAppendingPathComponent:"setting.json"
        set settings to current application's NSData's dataWithContentsOfFile:settingsPath
        set parsed to current application's NSJSONSerialization's JSONObjectWithData:settings options:0 |error|:(missing value)
        if (parsed's objectForKey:"CurrentProfile") as text is not (profile's objectForKey:"selection") as text then error "changed"
    on error
        error "LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED"
    end try
end confirmProfile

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

set activeProfile to req's objectForKey:"profile"
confirmProfile(activeProfile)
set the clipboard to targetName
tell application "System Events"
    keystroke "w" using {command down, shift down}
    delay 0.4
    if not (frontmost of process "企业微信") then
        keystroke "w" using {command down, shift down}
        delay 0.4
    end if
    my confirmProfile(activeProfile)
    keystroke "f" using command down
    delay 0.5
    keystroke "a" using command down
    keystroke "v" using command down
    delay 1
    my confirmProfile(activeProfile)
    key code 36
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
        my confirmProfile(activeProfile)
        keystroke "a" using command down
        key code 51
        keystroke "v" using command down
        delay 1
        my confirmProfile(activeProfile)
        key code 36
    end if
end tell
return "submitted"
