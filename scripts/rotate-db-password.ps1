# Replace the database password of a Docker Compose installation.
#
#   .\scripts\rotate-db-password.ps1
#
# Changes it inside Postgres, writes it to .env and recreates the containers
# (about a minute of downtime). Data volumes are not touched. If the app does
# not come back healthy, the previous password is restored.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
if (-not (Test-Path docker-compose.yml) -or -not (Test-Path .env)) { throw 'Run this from an EmperorClaw Docker installation (docker-compose.yml and .env).' }

# Windows PowerShell turns native stderr into errors under 'Stop'; judge by exit code.
function Invoke-Compose([string[]]$Arguments, [string]$InputText) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($InputText) { $InputText | & docker compose @Arguments 2>&1 | Out-Null }
        else { & docker compose @Arguments 2>&1 | Out-Null }
        return ($LASTEXITCODE -eq 0)
    } finally { $ErrorActionPreference = $previous }
}
# Sent over stdin and the container's local socket: never in a process list.
function Set-DbPassword([string]$Password) {
    $sql = "ALTER USER emperor PASSWORD '" + $Password.Replace("'", "''") + "';"
    return (Invoke-Compose @('exec', '-T', 'postgres', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'emperor', '-d', 'emperor') $sql)
}
function Test-AppHealthy {
    for ($attempt = 1; $attempt -le 90; $attempt++) {
        if (Invoke-Compose @('exec', '-T', 'app', 'wget', '-qO-', 'http://127.0.0.1:3000/api/health')) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
$envPath = (Resolve-Path .env).Path

if (-not (Invoke-Compose @('exec', '-T', 'postgres', 'pg_isready', '-U', 'emperor', '-d', 'emperor'))) { throw 'The postgres service is not running. Start it with: docker compose up -d' }

$original = [IO.File]::ReadAllText($envPath)
$lines = $original -split "`r?`n"
$oldPassword = 'emperor'
foreach ($line in $lines) { if ($line.StartsWith('POSTGRES_PASSWORD=')) { $oldPassword = $line.Substring(18) } }
if ($oldPassword -match '^"(.*)"$' -or $oldPassword -match "^'(.*)'$") { $oldPassword = $Matches[1] }
if (-not $oldPassword) { $oldPassword = 'emperor' }
$bytes = New-Object byte[] 32
$random = [Security.Cryptography.RandomNumberGenerator]::Create()
$random.GetBytes($bytes)
$newPassword = -join ($bytes | ForEach-Object { $_.ToString('x2') })

$done = $false
try {
    Write-Host 'Changing the database password...'
    if (-not (Set-DbPassword $newPassword)) { throw 'Postgres refused the new password.' }
    $kept = @($lines | Where-Object { -not $_.StartsWith('POSTGRES_PASSWORD=') })
    while ($kept.Count -gt 0 -and $kept[-1] -eq '') { $kept = @($kept | Select-Object -First ($kept.Count - 1)) }
    [IO.File]::WriteAllText($envPath, (($kept + "POSTGRES_PASSWORD=$newPassword") -join "`n") + "`n", $utf8)
    if (-not (Invoke-Compose @('up', '-d'))) { throw 'docker compose up failed.' }
    Write-Host 'Waiting for the app...'
    if (-not (Test-AppHealthy)) { throw 'The app did not become healthy.' }
    $done = $true
    Write-Host 'Done. The new password is in .env.'
} finally {
    # Also runs on Ctrl+C.
    if (-not $done) {
        Write-Host 'The change did not complete. Restoring the previous password...'
        [IO.File]::WriteAllText($envPath, $original, $utf8)
        [void](Invoke-Compose @('up', '-d', 'postgres'))
        for ($attempt = 1; $attempt -le 30; $attempt++) { if (Set-DbPassword $oldPassword) { break }; Start-Sleep -Seconds 2 }
        [void](Invoke-Compose @('up', '-d'))
        if (Test-AppHealthy) { Write-Host 'Restored. Nothing changed.' }
        else { Write-Host 'The app is not healthy. Check: docker compose logs app postgres' }
    }
}
