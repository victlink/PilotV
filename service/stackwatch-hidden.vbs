' PilotV-StackWatch 无窗口包装器。
'
' 与 watchdog-hidden.vbs / startup-hidden.vbs 同一套理由：
' 本机 Windows Terminal 是默认控制台宿主 (DelegationConsole -> wt.exe)，
' 控制台程序会被委托给 wt.exe 开真实 Terminal 窗口，此时
' -WindowStyle Hidden 与任务计划程序的 <Hidden>true</Hidden> 全部失效。
' wscript.exe 属 GUI 子系统，不会被委托给 WT，sh.Run 0 可真正隐藏窗口。
Option Explicit
Dim sh, q
Set sh = CreateObject("WScript.Shell")
q = Chr(34)

sh.Run "C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & q & "C:\Users\music\AppData\Local\PilotV\repo\service\stack-watch.ps1" & q, 0, False

Set sh = Nothing