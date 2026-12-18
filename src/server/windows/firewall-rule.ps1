#Requires -RunAsAdministrator
# Allow the audiobook server's port on the Tailscale interface only, between Tailscale
# addresses only. Run by the user in an elevated PowerShell; safe to run again (the
# rule has a fixed name and is replaced only after the inputs are checked):
#   powershell -NoProfile -ExecutionPolicy Bypass -File firewall-rule.ps1
param(
    [ValidateRange(1, 65535)][int]$Port = 8443,
    [ValidatePattern('^[^*?\[\]]+$')][string]$InterfaceAlias = "Tailscale"
)
$ErrorActionPreference = "Stop"
$name = "audiobook-app-https-tailscale"

$adapters = @(Get-NetAdapter -Name $InterfaceAlias)
if ($adapters.Count -ne 1 -or $adapters[0].InterfaceDescription -notlike "*Tailscale*") {
    throw "adapter '$InterfaceAlias' is not the Tailscale adapter"
}
Remove-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
New-NetFirewallRule -Name $name -DisplayName "audiobook-app HTTPS (Tailscale only)" `
    -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port `
    -InterfaceAlias $InterfaceAlias -LocalAddress 100.64.0.0/10 -RemoteAddress 100.64.0.0/10 `
    -Profile Any | Select-Object Name, Enabled, Action
