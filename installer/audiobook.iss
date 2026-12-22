; Inno Setup 6 installer script for Audiobooks (per-user Windows install).
; Built by installer\build.ps1, which stages files into installer\build\app\
; and invokes ISCC.exe with /DAppVersion=<version>.

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif

[Setup]
AppId={{A7E3C694-5D2B-4F81-9B6E-3C148D7A2F50}
AppName=Audiobooks
AppVersion={#AppVersion}
UninstallDisplayName=Audiobooks
PrivilegesRequired=lowest
; With PrivilegesRequired=lowest, Inno Setup passes RedirectionGuard on to the [Run]
; children, and uv then cannot create the junction of its managed Python
; ("untrusted mount point", os error 448). Everything here is in the user's own
; folder, where the guard protects nothing.
RedirectionGuard=no
DefaultDirName={localappdata}\Programs\audiobook-app
DisableProgramGroupPage=yes
LicenseFile=build\app\LICENSE
OutputDir=dist
OutputBaseFilename=audiobook-setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
WizardStyle=modern

[Messages]
FinishedLabel=Setup has finished installing [name] on your computer.%n%nNext steps (pairing your phone, choosing a language model and saving its key, and installing the voice models) happen in the control panel in your browser.%n%nMake sure Tailscale is installed and signed in on this PC, with HTTPS certificates enabled in your tailnet.
FinishedLabelNoIcons=Setup has finished installing [name] on your computer.%n%nNext steps (pairing your phone, choosing a language model and saving its key, and installing the voice models) happen in the control panel in your browser.%n%nMake sure Tailscale is installed and signed in on this PC, with HTTPS certificates enabled in your tailnet.

[Files]
Source: "build\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Audiobooks"; Filename: "{app}\server\.venv\Scripts\pythonw.exe"; Parameters: "-m audiobook.tray"; WorkingDir: "{app}\server"; Comment: "Open the Audiobooks control panel and start the server"
Name: "{userstartup}\Audiobooks"; Filename: "{app}\server\.venv\Scripts\pythonw.exe"; Parameters: "-m audiobook.tray"; WorkingDir: "{app}\server"; Comment: "Start Audiobooks when you sign in"

; uv and the firewall rule are run from [Code], which can see whether they worked; so is
; the start after a silent setup.
[Run]
Filename: "{app}\server\.venv\Scripts\pythonw.exe"; Parameters: "-m audiobook.tray"; WorkingDir: "{app}\server"; Description: "Start Audiobooks"; Flags: nowait postinstall skipifsilent skipifdoesntexist

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -Command ""$app = $PWD.ProviderPath.TrimEnd('\') + '\'; Set-Location $env:TEMP; foreach ($part in 'audiobook.tray', 'audiobook.serve') {{ Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -like ('*' + $part + '*') -and (($_.ExecutablePath -and $_.ExecutablePath.StartsWith($app, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.IndexOf($app, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) } | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $_.ProcessId -Timeout 5 -ErrorAction SilentlyContinue } }"""; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; RunOnceId: "StopAudiobookProcesses"
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -Command ""Remove-NetFirewallRule -Name 'audiobook-app-https-tailscale' -ErrorAction SilentlyContinue"""; Verb: runas; Flags: shellexec waituntilterminated runhidden; RunOnceId: "RemoveFirewallRule"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\server\.venv"
Type: filesandordirs; Name: "{app}\python"
Type: files; Name: "{app}\uv-sync.log"
Type: filesandordirs; Name: "{app}\server\__pycache__"
Type: filesandordirs; Name: "{app}\server\audiobook\__pycache__"
Type: filesandordirs; Name: "{app}\server\gpu\__pycache__"
Type: dirifempty; Name: "{app}\server\audiobook"
Type: dirifempty; Name: "{app}\server\gpu"
Type: dirifempty; Name: "{app}\server"
Type: dirifempty; Name: "{app}"

[Code]
function SetEnvironmentVariable(lpName, lpValue: string): BOOL;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

const
  FirewallRulesKey = 'SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules';
  FirewallRuleName = 'audiobook-app-https-tailscale';

var
  ServerInstalled: Boolean;

function PowerShell: string;
begin
  Result := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
end;

// Python and the server's packages, with a log. True only when uv says it worked: after a
// failed update the old environment is still there, so looking for its files is not enough.
function InstallServer: Boolean;
var
  ResultCode: Integer;
begin
  SetEnvironmentVariable('UV_PYTHON_INSTALL_DIR', ExpandConstant('{app}\python'));
  // Never a Python that is on this PC already: it can be removed or changed, and
  // StopRunningApp finds the app's processes by its folder.
  SetEnvironmentVariable('UV_PYTHON_PREFERENCE', 'only-managed');
  WizardForm.StatusLabel.Caption := 'Installing Python and the server...';
  Result := Exec(ExpandConstant('{cmd}'),
    ExpandConstant('/d /c ""{app}\uv.exe" sync --project "{app}\server" --python 3.12 --no-dev --frozen > "{app}\uv-sync.log" 2>&1"'),
    ExpandConstant('{app}\server'), SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Log(Format('uv sync: code %d', [ResultCode]));
  Result := Result and (ResultCode = 0);
end;

function FirewallRuleInstalled: Boolean;
begin
  Result := RegValueExists(HKLM, FirewallRulesKey, FirewallRuleName);
end;

// The same rule as server\windows\firewall-rule.ps1. The command itself is passed to the
// administrator's PowerShell: a script in the user's own folder could be swapped by any
// program of the user before it runs with those rights.
procedure AddFirewallRule;
var
  ResultCode: Integer;
begin
  WizardForm.StatusLabel.Caption := 'Allowing HTTPS on the Tailscale firewall interface...';
  ShellExec('runas', PowerShell,
    '-NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = ''Stop''; ' +
    '$a = @(Get-NetAdapter -Name Tailscale); ' +
    'if ($a.Count -ne 1 -or $a[0].InterfaceDescription -notlike ''*Tailscale*'') { throw ''no Tailscale adapter'' }; ' +
    'Remove-NetFirewallRule -Name ' + FirewallRuleName + ' -ErrorAction SilentlyContinue; ' +
    'New-NetFirewallRule -Name ' + FirewallRuleName + ' -DisplayName ''audiobook-app HTTPS (Tailscale only)'' ' +
    '-Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 -InterfaceAlias Tailscale ' +
    '-LocalAddress 100.64.0.0/10 -RemoteAddress 100.64.0.0/10 -Profile Any"',
    ExpandConstant('{sys}'), SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Log(Format('firewall rule: code %d', [ResultCode]));
end;

// The tray first: it starts the server again when that ends. The server takes its GPU
// programs with it (they share a job object).
procedure StopRunningApp;
var
  ResultCode: Integer;
begin
  if DirExists(ExpandConstant('{app}')) then
    Exec(PowerShell,
      '-NoProfile -ExecutionPolicy Bypass -Command "$app = $PWD.ProviderPath.TrimEnd(''\'') + ''\''; Set-Location $env:TEMP; ' +
      'foreach ($part in ''audiobook.tray'', ''audiobook.serve'') { Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like (''*'' + $part + ''*'') -and ' +
      '(($_.ExecutablePath -and $_.ExecutablePath.StartsWith($app, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine.IndexOf($app, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) } | ' +
      'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $_.ProcessId -Timeout 5 -ErrorAction SilentlyContinue } }"',
      ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if CurStep = ssInstall then
    StopRunningApp
  else if CurStep = ssPostInstall then
  begin
    ServerInstalled := InstallServer;
    // Not in a silent setup: nobody may be there to answer the administrator prompt.
    if not FirewallRuleInstalled and not WizardSilent then
      AddFirewallRule;
    if WizardSilent then
    begin
      if ServerInstalled then
        Exec(ExpandConstant('{app}\server\.venv\Scripts\pythonw.exe'), '-m audiobook.tray',
          ExpandConstant('{app}\server'), SW_SHOWNORMAL, ewNoWait, ResultCode);
    end
    else
    begin
      if not ServerInstalled then
        MsgBox(
          'Python 3.12 and the server could not be installed (check your internet connection), so Audiobooks cannot start yet.' + #13#10 + #13#10 +
          'Run this setup again to finish. Details: ' + ExpandConstant('{app}\uv-sync.log'),
          mbError, MB_OK);
      if not FirewallRuleInstalled then
        MsgBox(
          'The Windows Firewall rule for Tailscale was not added (either the administrator prompt was declined or Tailscale is not installed yet).' + #13#10 + #13#10 +
          'Setup will continue, but your phone cannot connect to the server without this rule. After Tailscale is installed and signed in, run this setup again.',
          mbInformation, MB_OK);
    end;
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
var
  I: Integer;
begin
  if (CurPageID = wpFinished) and not ServerInstalled then
  begin
    for I := 0 to WizardForm.RunList.Items.Count - 1 do
      WizardForm.RunList.Checked[I] := False;
    WizardForm.RunList.Visible := False;
    WizardForm.FinishedLabel.Caption := 'Python and the server are not installed yet, so Audiobooks cannot start. Run this setup again to finish.';
  end;
end;

// A silent setup must not report success either.
function GetCustomSetupExitCode: Integer;
begin
  if ServerInstalled then
    Result := 0
  else
    Result := 20;
end;
