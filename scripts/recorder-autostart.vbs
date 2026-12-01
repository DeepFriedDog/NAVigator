' Hidden launcher for the NAVigator recorder (used by the "NAVigator-Recorder" scheduled task at logon).
' Runs `node scripts\start-recorder.mjs` with no window; that script exits immediately if the recorder is already running.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.Run "node scripts\start-recorder.mjs", 0, False
