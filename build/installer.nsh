# dsh-desktop: uninstall cleanup for the `dsh` CLI on the user's PATH (AGENTS.md 1d).
#
# customUnInstall is inserted at the very END of electron-builder's uninstall
# section: $INSTDIR is already gone and, with --delete-app-data, so is
# %APPDATA%\<productName>. The work is therefore done by a self-contained
# PowerShell script (build/dsh-cli-path-uninstall.ps1) that needs nothing from
# the install dir: it is embedded in the uninstaller and extracted on demand.
#
# ASCII only on purpose: makensis runs with -WX (warnings are errors) and the
# file is compiled on machines whose code page we do not control.
#
# The ONLY reason the command is split in two variants is the real-machine e2e,
# which defines DSH_CLI_PATH_UNINSTALL_ARGS to point the same script at a
# sandbox. A release build never defines it, so no argument is passed and the
# script's baked-in defaults are what runs.

!ifmacrodef customUnInstall
  # Already defined: this file was included twice (buildResources is on the
  # include path, and installSection.nsh also does `!include installer.nsh`).
  # Defining the macro again would be a fatal error, so do nothing.
!else

!define DSH_CLI_PATH_UNINSTALL_CMD `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\dsh-cli-path-uninstall.ps1"`

!macro dshCliPathUninstall
  File /oname=$PLUGINSDIR\dsh-cli-path-uninstall.ps1 "${BUILD_RESOURCES_DIR}\dsh-cli-path-uninstall.ps1"
  DetailPrint "dsh CLI: removing the user PATH entry and the shim"
  !ifdef DSH_CLI_PATH_UNINSTALL_ARGS
    nsExec::ExecToLog `${DSH_CLI_PATH_UNINSTALL_CMD} ${DSH_CLI_PATH_UNINSTALL_ARGS}`
  !else
    nsExec::ExecToLog `${DSH_CLI_PATH_UNINSTALL_CMD}`
  !endif
  Pop $R0
  ${if} $R0 != 0
    # Never fail the uninstall over this: the PATH entry and <userData>\bin are
    # simply left in place (the pre-hook behaviour), and the reason is in the
    # detail log above.
    DetailPrint "dsh CLI: cleanup did not run (exit $R0) - the PATH entry and <userData>\bin were left in place"
  ${endif}
!macroend

!macro customUnInstall
  # An upgrade runs the OLD uninstaller with --updated (electron-builder's
  # uninstallOldVersion passes it). Never touch anything then: the new version
  # re-publishes on its first launch, and stripping the entry here would break
  # the user's `dsh` in between. ${isUpdated} is the same signal through
  # StdUtils; either one is enough.
  # $R7/$R8 keep $R0 free: the nsExec exit code lands in $R0 and nothing else
  # in the section reads it afterwards.
  ${GetParameters} $R7
  ClearErrors
  ${GetOptions} $R7 "--updated" $R8
  ${if} ${Errors}
    ClearErrors
    ${if} ${isUpdated}
      DetailPrint "dsh CLI: keeping the PATH entry (upgrade)"
    ${else}
      !insertmacro dshCliPathUninstall
    ${endif}
  ${else}
    DetailPrint "dsh CLI: keeping the PATH entry (upgrade)"
  ${endif}
!macroend

!endif
