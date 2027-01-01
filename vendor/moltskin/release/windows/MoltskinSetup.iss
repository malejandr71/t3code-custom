; Moltskin Windows x64 Installer (Inno Setup 6)
; Produces: Moltskin-<Version>-Setup-x64.exe (per-user install, zero UAC prompt required)
;
; Build via release\windows\build_release.ps1 or directly:
;   ISCC.exe /DAppVersion=158.0.8127.88 /DBundleDir=dist\Moltskin-158.0.8127.88-Windows-x64 release\windows\MoltskinSetup.iss

#ifndef AppVersion
  #define AppVersion "158.0.8127.88"
#endif
#ifndef BundleDir
  #define BundleDir "..\..\dist\Moltskin-" + AppVersion + "-Windows-x64"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist"
#endif

[Setup]
AppId={{8F9C3F41-6D52-4A7B-A41B-5D0D2E9B7C14}
AppName=Moltskin
AppVersion={#AppVersion}
AppVerName=Moltskin {#AppVersion}
AppPublisher=Moltskin Open Source
AppPublisherURL=https://github.com/yushui2022/Moltskin-Browser
AppSupportURL=https://github.com/yushui2022/Moltskin-Browser/issues
DefaultDirName={localappdata}\Moltskin
DefaultGroupName=Moltskin
AllowNoIcons=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
SetupIconFile=moltskin.ico
UninstallDisplayIcon={app}\Moltskin.exe
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
OutputDir={#OutputDir}
OutputBaseFilename=Moltskin-{#AppVersion}-Setup-x64
ChangesEnvironment=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#BundleDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Moltskin"; Filename: "{app}\Moltskin.exe"; IconFilename: "{app}\moltskin.ico"
Name: "{group}\Uninstall Moltskin"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Moltskin"; Filename: "{app}\Moltskin.exe"; IconFilename: "{app}\moltskin.ico"; Tasks: desktopicon

[Registry]
; Register moltskin:// custom URL scheme for current user (mobile pairing / deep links)
Root: HKCU; Subkey: "Software\Classes\moltskin"; ValueType: string; ValueName: ""; ValueData: "URL:Moltskin Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\moltskin"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\moltskin\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\Moltskin.exe,0"
Root: HKCU; Subkey: "Software\Classes\moltskin\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Moltskin.exe"" ""%1"""

[Run]
; Pre-grant Chromium AppContainer read/execute ACL during installation so first launch is instant
Filename: "{sys}\icacls.exe"; Parameters: """{app}\Browser"" /grant *S-1-15-2-1:(OI)(CI)RX /T /Q"; Flags: runhidden waituntilterminated
Filename: "{app}\Moltskin.exe"; Description: "{cm:LaunchProgram,Moltskin}"; Flags: nowait postinstall skipifsilent
