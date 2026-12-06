; Allatone Connect uninstaller: also remove its "start with Windows" and allatone-connect:// links
; (never the Allatone app's own — that one stays when Connect is removed)
!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Allatone Connect"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Allatone Connect"
  DeleteRegKey HKCU "Software\Classes\allatone-connect"
  DeleteRegKey HKLM "Software\Classes\allatone-connect"
!macroend
