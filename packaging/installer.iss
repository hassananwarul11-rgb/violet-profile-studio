; Orbit Browser installer — Inno Setup 6
; Build the app first (build.ps1), then compile this script, e.g.:
;   ISCC.exe /DAppVersion=1.0.0 installer.iss
; or simply:  powershell -ExecutionPolicy Bypass -File .\build.ps1 -Installer
;
; Optional defines:
;   AppVersion  installer/app version        (default 1.0.0)
;   SourceDir   PyInstaller onedir output    (default dist\OrbitBrowser)

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "dist\OrbitBrowser"
#endif

#define AppName "Orbit Browser"
#define AppExeName "OrbitBrowser.exe"
#define AppPublisher "Orbit Browser"
#define AppUserModelID "OrbitBrowser.App"

[Setup]
; Keep this AppId stable across releases so upgrades/uninstall work correctly.
AppId={{0B7CCA47-A7E9-4276-B435-3A97EC99BDFB}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
VersionInfoVersion={#AppVersion}
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} Setup
; Installs to C:\Program Files\Orbit Browser on 64-bit Windows.
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=no
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=dist\installer
OutputBaseFilename=OrbitBrowser-Setup-{#AppVersion}
SetupIconFile=..\app\orbit.ico
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\{#AppExeName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
; Ask to close a running Orbit Browser before installing/uninstalling.
CloseApplications=yes
CloseApplicationsFilter={#AppExeName}
RestartApplications=no
AllowNoIcons=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "startmenuicon"; Description: "Create a &Start Menu shortcut"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#AppExeName}"; AppUserModelID: "{#AppUserModelID}"; Tasks: startmenuicon
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"; Tasks: startmenuicon
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\{#AppExeName}"; AppUserModelID: "{#AppUserModelID}"; Tasks: desktopicon

[Run]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""Orbit Browser"" dir=in action=allow program=""{app}\{#AppExeName}"" enable=yes profile=private"; Flags: runhidden waituntilterminated; StatusMsg: "Adding Orbit Browser firewall rule..."
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent
