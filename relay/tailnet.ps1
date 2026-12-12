#Requires -Version 5.1
# tailnet.ps1 - relay over HTTPS on the tailnet, no cloudflared and no public URL.
#
# Same job as tailnet.sh: certificate for this machine's ts.net name, a token, web-push keys, then
# start.ps1 with a TLS listener on the tailnet IP and the plaintext listener left on loopback.
#
#   .\tailnet.ps1
#   $env:HERDR_REMOTES = "pc25"; .\tailnet.ps1

$ErrorActionPreference = "Stop"

$configDir = $env:HERDR_CONFIG_DIR
if ([string]::IsNullOrWhiteSpace($configDir)) {
    $configDir = Join-Path $env:USERPROFILE ".config\herdr-remote"
}
$secretsFile = Join-Path $configDir "secrets.env"
$certDir = Join-Path $configDir "certs"
$port = $env:HERDR_RELAY_PORT
if ([string]::IsNullOrWhiteSpace($port)) {
    $port = "8375"
}

function Get-SecretValue {
    param([string]$Name)
    if (-not (Test-Path -LiteralPath $secretsFile -PathType Leaf)) {
        return ""
    }
    $match = Select-String -LiteralPath $secretsFile -Pattern "^$Name=(.*)$" | Select-Object -Last 1
    if ($null -eq $match) {
        return ""
    }
    return $match.Matches[0].Groups[1].Value
}

$tailscale = Get-Command tailscale -CommandType Application -ErrorAction SilentlyContinue
if ($null -eq $tailscale) {
    Write-Error "tailscale CLI not found on PATH." -ErrorAction Continue
    exit 1
}
$uv = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue

$status = & $tailscale.Source status --json | ConvertFrom-Json
$dnsName = (($status.Self.DNSName) -replace "\.$", "")
if ([string]::IsNullOrWhiteSpace($dnsName)) {
    Write-Error "No MagicDNS name for this machine. Enable MagicDNS and HTTPS certificates in the tailnet admin console." -ErrorAction Continue
    exit 1
}
$tailnetIp = @($status.Self.TailscaleIPs | Where-Object { $_ -notmatch ":" })[0]
if ([string]::IsNullOrWhiteSpace($tailnetIp)) {
    Write-Error "No tailnet IPv4 address; is tailscaled running?" -ErrorAction Continue
    exit 1
}

# Cheap when cached; Tailscale renews as expiry approaches, so this runs on every start.
New-Item -ItemType Directory -Force -Path $certDir | Out-Null
$tlsCert = Join-Path $certDir "$dnsName.crt"
$tlsKey = Join-Path $certDir "$dnsName.key"
Write-Host "Certificate: $dnsName"
& $tailscale.Source cert --cert-file $tlsCert --key-file $tlsKey $dnsName | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Error "tailscale cert failed. Is HTTPS enabled for this tailnet?" -ErrorAction Continue
    exit 1
}

if ([string]::IsNullOrWhiteSpace($env:HERDR_RELAY_TOKEN)) {
    $env:HERDR_RELAY_TOKEN = Get-SecretValue "HERDR_RELAY_TOKEN"
}
if ([string]::IsNullOrWhiteSpace($env:HERDR_RELAY_TOKEN)) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $env:HERDR_RELAY_TOKEN = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    Add-Content -LiteralPath $secretsFile -Value "HERDR_RELAY_TOKEN=$($env:HERDR_RELAY_TOKEN)"
    Write-Host "Generated a relay token (saved to $secretsFile)"
}

if ([string]::IsNullOrWhiteSpace($env:HERDR_VAPID_PUBLIC) -and $null -ne $uv) {
    $env:HERDR_VAPID_PUBLIC = Get-SecretValue "HERDR_VAPID_PUBLIC"
    $env:HERDR_VAPID_PRIVATE = Get-SecretValue "HERDR_VAPID_PRIVATE"
    if ([string]::IsNullOrWhiteSpace($env:HERDR_VAPID_PUBLIC)) {
        $generator = "import base64;from py_vapid import Vapid01;from cryptography.hazmat.primitives import serialization as s;v=Vapid01();v.generate_keys();b=lambda r: base64.urlsafe_b64encode(r).decode().rstrip('=');print(b(v.private_key.private_numbers().private_value.to_bytes(32,'big')));print(b(v.public_key.public_bytes(s.Encoding.X962,s.PublicFormat.UncompressedPoint)))"
        $keys = & $uv.Source run --quiet --with py-vapid python -c $generator 2>$null
        if ($LASTEXITCODE -eq 0 -and @($keys).Count -ge 2) {
            $env:HERDR_VAPID_PRIVATE = @($keys)[0]
            $env:HERDR_VAPID_PUBLIC = @($keys)[1]
            Add-Content -LiteralPath $secretsFile -Value "HERDR_VAPID_PUBLIC=$($env:HERDR_VAPID_PUBLIC)"
            Add-Content -LiteralPath $secretsFile -Value "HERDR_VAPID_PRIVATE=$($env:HERDR_VAPID_PRIVATE)"
            Write-Host "Generated web-push keys (saved to $secretsFile)"
        }
        else {
            Write-Warning "Could not generate web-push keys. Notifications stay off; the app works."
        }
    }
}

$env:HERDR_TLS_CERT = $tlsCert
$env:HERDR_TLS_KEY = $tlsKey
if ([string]::IsNullOrWhiteSpace($env:HERDR_TLS_HOST)) {
    $env:HERDR_TLS_HOST = $tailnetIp
}
if ([string]::IsNullOrWhiteSpace($env:HERDR_TLS_PORT)) {
    $env:HERDR_TLS_PORT = $port
}
$env:HERDR_RELAY_PORT = $port
if ([string]::IsNullOrWhiteSpace($env:HERDR_RELAY_HOST)) {
    $env:HERDR_RELAY_HOST = "127.0.0.1"
}
# The tailnet replaces the tunnel; leaving a mode set would start cloudflared too.
$env:HERDR_TUNNEL_MODE = "none"

Write-Host ""
Write-Host "Phone / browser:  https://${dnsName}:$($env:HERDR_TLS_PORT)/?token=$($env:HERDR_RELAY_TOKEN)"
Write-Host "Local clients:    ws://127.0.0.1:$port"
# Scan-to-pair, only for an interactive console: through a pipe or a log file this is noise.
if (-not [Console]::IsOutputRedirected -and $null -ne $uv) {
    Write-Host ""
    Write-Host "Scan with the phone camera - this links the app, token included:"
    Write-Host ""
    & $uv.Source run --quiet (Join-Path $PSScriptRoot "connect_qr.py") "https://${dnsName}:$($env:HERDR_TLS_PORT)/?token=$($env:HERDR_RELAY_TOKEN)"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "(QR unavailable; open the address above instead)"
    }
    Write-Host ""
}
if ([string]::IsNullOrWhiteSpace($env:HERDR_REMOTES)) {
    Write-Host ""
    Write-Host "Watching this machine only. Set HERDR_REMOTES=<ssh-host>[,<host>] to add another"
    Write-Host "tailnet machine (it must run herdr; ssh must log in without a password)."
}
Write-Host ""

& (Join-Path $PSScriptRoot "start.ps1")
