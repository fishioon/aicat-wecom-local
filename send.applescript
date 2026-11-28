use framework "Foundation"
use framework "AppKit"
use scripting additions

set raw to current application's NSFileHandle's fileHandleWithStandardInput()'s readDataToEndOfFile()
set req to current application's NSJSONSerialization's JSONObjectWithData:raw options:0 |error|:(missing value)
set targetName to (req's objectForKey:"searchName") as text
set bodyText to ""
if (req's objectForKey:"text") is not missing value then set bodyText to (req's objectForKey:"text") as text
if targetName is "" then error "INVALID_SEND_REQUEST"
set imagePath to req's objectForKey:"imagePath"
set sendingImage to imagePath is not missing value
if sendingImage then
    set imagePath to imagePath as text
    set imageObject to current application's NSImage's alloc()'s initWithContentsOfFile:imagePath
    if imageObject is missing value then error "LOCAL_SEND_IMAGE_UNREADABLE"
end if

set the clipboard to targetName
tell application "System Events"
    keystroke "w" using {command down, shift down}
    delay 0.4
    if not (frontmost of process "企业微信") then
        keystroke "w" using {command down, shift down}
        delay 0.4
    end if
    keystroke "f" using command down
    delay 0.5
    keystroke "a" using command down
    keystroke "v" using command down
    delay 1
    key code 36
    delay 2
    if sendingImage then
        set pasteboard to current application's NSPasteboard's generalPasteboard()
        pasteboard's clearContents()
        set imageData to imageObject's TIFFRepresentation()
        if imageData is missing value then error "LOCAL_SEND_IMAGE_UNREADABLE"
        set wroteImage to pasteboard's setData:imageData forType:(current application's NSPasteboardTypeTIFF)
        if not (wroteImage as boolean) then error "LOCAL_SEND_IMAGE_CLIPBOARD_FAILED"
    else if bodyText is not "" then
        set the clipboard to bodyText
    end if
    if sendingImage or bodyText is not "" then
        delay 0.5
        keystroke "a" using command down
        key code 51
        keystroke "v" using command down
        delay 1
        key code 36
    end if
end tell
return "submitted"
