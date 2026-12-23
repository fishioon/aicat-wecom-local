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

on confirmGroup(targetName, expected)
    tell application "System Events" to tell process "企业微信"
        if bundle identifier is not "com.tencent.WeWorkMac" or not frontmost then error "NOT_WECOM"
        if name of front window is not "企业微信" then error "WRONG_WINDOW"
        set pane to last splitter group of splitter group 1 of front window
        if value of text field 2 of pane is not targetName then error "WRONG_GROUP"
        if value of static text 1 of pane does not contain "群主" then error "NOT_GROUP"
        set box to value of attribute "AXFocusedUIElement"
        if role of box is not "AXTextArea" then error "NOT_COMPOSER"
        set draft to value of box as text
    end tell
    considering case, diacriticals, punctuation and white space
        if draft is not expected then
            if expected is "" then error "EXISTING_DRAFT"
            error "DRAFT_MISMATCH"
        end if
    end considering
end confirmGroup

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
set requireGroup to (req's objectForKey:"requireGroup") is not missing value
if requireGroup then
    if sendingFile then error "INVALID_SEND_REQUEST"
    set previousClip to the clipboard
end if
try
    set the clipboard to targetName
    tell application "System Events"
        keystroke "w" using {command down, shift down}
        delay 0.4
        if not (frontmost of process "企业微信") then
            keystroke "w" using {command down, shift down}
            delay 0.4
        end if
        if not (frontmost of process "企业微信") then error "NOT_WECOM"
        my confirmProfile(activeProfile)
        keystroke "f" using command down
        delay 0.5
        if requireGroup then
            tell process "企业微信"
                if not frontmost or bundle identifier is not "com.tencent.WeWorkMac" then error "NOT_WECOM"
                set searchBox to value of attribute "AXFocusedUIElement"
                if role of searchBox is not "AXTextField" then error "NO_SEARCH_FOCUS"
            end tell
        end if
        keystroke "a" using command down
        keystroke "v" using command down
        delay 1
        if requireGroup then
            tell process "企业微信"
                if not frontmost or not focused of searchBox or value of searchBox is not targetName then error "SEARCH_MISMATCH"
            end tell
        end if
        my confirmProfile(activeProfile)
        key code 36
        delay 2
        if requireGroup then my confirmGroup(targetName, "")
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
            if requireGroup then
                my confirmGroup(targetName, "")
            else
                keystroke "a" using command down
                key code 51
            end if
            keystroke "v" using command down
            delay 1
            my confirmProfile(activeProfile)
            if requireGroup then my confirmGroup(targetName, bodyText)
            key code 36
        end if
    end tell
on error reason number code
    if requireGroup then set the clipboard to previousClip
    error reason number code
end try
if requireGroup then set the clipboard to previousClip
return "submitted"
