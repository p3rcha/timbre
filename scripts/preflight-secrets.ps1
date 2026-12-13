<#
.SYNOPSIS
  Checks the shape of the Hacienda sandbox credentials before the gate is run.

.DESCRIPTION
  Answers one question -- "are these four files the right KIND of thing?" --
  and answers it without ever printing, logging or returning a value from any
  of them. Every check below reports a verdict and a reason; none reports
  content.

  It exists because the alternative was guessing from file sizes. A 53-byte
  `certificate.p12` was diagnosed that way once, and being right by inference is
  not the same as being able to check.

  ## What it cannot tell you

  Whether the PIN is the RIGHT pin, or the password the right password. Only
  Hacienda can answer that, which is what `bun run test:sandbox` is for. This
  script only rules out the failures that are visible from the outside: a
  binary that is text, a symlink that survived a zip as a path, a field holding
  JSON instead of a line, a master key still set to the published default.

.EXAMPLE
  .\scripts\preflight-secrets.ps1
.EXAMPLE
  .\scripts\preflight-secrets.ps1 -SecretsDir D:\elsewhere\secrets
#>

[CmdletBinding()]
param(
    [string]$SecretsDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'secrets'),
    [string]$EnvFile = (Join-Path (Split-Path -Parent $PSScriptRoot) '.env')
)

$ErrorActionPreference = 'Stop'
$script:Failures = 0

function Report {
    param([string]$Item, [bool]$Ok, [string]$Detail)
    if ($Ok) {
        Write-Host ("  PASS  {0,-20} {1}" -f $Item, $Detail) -ForegroundColor Green
    }
    else {
        $script:Failures++
        Write-Host ("  FAIL  {0,-20} {1}" -f $Item, $Detail) -ForegroundColor Red
    }
}

# A file that a zip turned back into its symlink target reads as a short line
# holding a path. That is the specific failure that produced a 53-byte
# "certificate", so it is checked by shape rather than by looking at the value.
function Test-LooksLikePath {
    param([byte[]]$Bytes)
    if ($Bytes.Length -eq 0 -or $Bytes.Length -gt 300) { return $false }
    foreach ($b in $Bytes) {
        # Any byte outside printable ASCII (plus tab/CR/LF) means it is not a path.
        if ($b -lt 9 -or ($b -gt 13 -and $b -lt 32) -or $b -gt 126) { return $false }
    }
    $text = [Text.Encoding]::ASCII.GetString($Bytes)
    return ($text -match '^[/~]' -or $text -match '^[A-Za-z]:\\')
}

function Test-IsMostlyText {
    param([byte[]]$Bytes)
    if ($Bytes.Length -eq 0) { return $true }
    $printable = 0
    foreach ($b in $Bytes) {
        if ($b -eq 9 -or $b -eq 10 -or $b -eq 13 -or ($b -ge 32 -and $b -le 126)) { $printable++ }
    }
    return (($printable / $Bytes.Length) -gt 0.95)
}

Write-Host ""
Write-Host "Hacienda sandbox credentials: $SecretsDir" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path $SecretsDir)) {
    Report 'secrets/' $false "directory does not exist"
    exit 1
}

# --- certificate.p12 -------------------------------------------------------
# A PKCS#12 is DER: an ASN.1 SEQUENCE, so byte 0 is 0x30. Anything textual here
# is the failure that produced "Too few bytes to read ASN.1 value".
$p12 = Join-Path $SecretsDir 'certificate.p12'
if (-not (Test-Path $p12)) {
    Report 'certificate.p12' $false "missing"
}
else {
    $bytes = [IO.File]::ReadAllBytes($p12)
    if (Test-LooksLikePath -Bytes $bytes) {
        Report 'certificate.p12' $false "holds a filesystem PATH, not a certificate - a symlink that a zip flattened. Copy the file the link pointed at."
    }
    elseif ($bytes.Length -lt 1024) {
        Report 'certificate.p12' $false "$($bytes.Length) bytes - far too small for a PKCS#12 (expect several KB)"
    }
    elseif ($bytes[0] -ne 0x30) {
        Report 'certificate.p12' $false "does not begin with an ASN.1 SEQUENCE (0x30); this is not DER. Binary-safe transfer only - base64, AirDrop, scp, USB."
    }
    elseif (Test-IsMostlyText -Bytes $bytes) {
        Report 'certificate.p12' $false "is text, not binary - something converted it in transit"
    }
    else {
        $hash = (Get-FileHash $p12 -Algorithm SHA256).Hash.ToLower()
        Report 'certificate.p12' $true "$($bytes.Length) bytes, DER"
        Write-Host ("        sha256 {0}" -f $hash) -ForegroundColor DarkGray
        Write-Host "        (compare against ``shasum -a 256`` on the machine it came from)" -ForegroundColor DarkGray
    }
}

# --- the three single-line fields -----------------------------------------
foreach ($field in @(
        @{ Name = 'certificate.pin'; What = 'the certificate PIN' },
        @{ Name = 'username'; What = 'the Hacienda IdP username' },
        @{ Name = 'password'; What = 'the Hacienda IdP password' })) {

    $path = Join-Path $SecretsDir $field.Name
    if (-not (Test-Path $path)) {
        Report $field.Name $false "missing - the gate skips without it"
        continue
    }

    $bytes = [IO.File]::ReadAllBytes($path)
    if ($bytes.Length -eq 0) {
        Report $field.Name $false "empty"
        continue
    }
    if (-not (Test-IsMostlyText -Bytes $bytes)) {
        Report $field.Name $false "is binary - $($field.What) should be plain text"
        continue
    }

    $text = [Text.Encoding]::UTF8.GetString($bytes)
    $lines = ($text -split "`r?`n" | Where-Object { $_ -ne '' }).Count

    if ($text.TrimStart().StartsWith('{') -or $text.TrimStart().StartsWith('[')) {
        Report $field.Name $false "holds JSON, not $($field.What). Put only the single value in this file."
    }
    elseif ($lines -gt 1) {
        Report $field.Name $false "holds $lines lines - it must hold only $($field.What)"
    }
    elseif ($text -ne $text.Trim()) {
        Report $field.Name $false "has leading or trailing whitespace, which is sent verbatim and will not match"
    }
    else {
        Report $field.Name $true "$($bytes.Length) bytes, one line"
    }
}

# --- .env: paths, and a master key that is not the published default -------
Write-Host ""
Write-Host "Configuration: $EnvFile" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path $EnvFile)) {
    Report '.env' $false "missing"
}
else {
    $envLines = Get-Content $EnvFile
    foreach ($expected in @(
            @{ Key = 'TIMBRE_SANDBOX_CERTIFICATE_PATH'; Value = '/run/secrets/hacienda/certificate.p12' },
            @{ Key = 'TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH'; Value = '/run/secrets/hacienda/certificate.pin' },
            @{ Key = 'TIMBRE_SANDBOX_USERNAME_PATH'; Value = '/run/secrets/hacienda/username' },
            @{ Key = 'TIMBRE_SANDBOX_PASSWORD_PATH'; Value = '/run/secrets/hacienda/password' })) {

        $line = $envLines | Where-Object { $_ -match "^\s*$($expected.Key)\s*=" } | Select-Object -First 1
        if (-not $line) {
            Report $expected.Key $false "not set"
        }
        else {
            $actual = ($line -split '=', 2)[1].Trim().Trim('"').Trim("'")
            if ($actual -eq $expected.Value) {
                Report $expected.Key $true "points inside the container mount"
            }
            else {
                Report $expected.Key $false "should be $($expected.Value) - these are IN-CONTAINER paths, not Windows ones"
            }
        }
    }

    foreach ($key in @('TIMBRE_SANDBOX_ISSUER_IDENTIFICATION', 'TIMBRE_SANDBOX_ACTIVITY_CODE')) {
        $line = $envLines | Where-Object { $_ -match "^\s*$key\s*=" } | Select-Object -First 1
        if ($line -and ($line -split '=', 2)[1].Trim() -ne '') {
            Report $key $true "set (not a secret)"
        }
        else {
            Report $key $false "required by the gate"
        }
    }

    # The compose default is 32 zero bytes -- a published value. Encrypting a
    # real certificate under it protects nothing, so this is checked by
    # comparison rather than trusted.
    $PUBLISHED_DEFAULT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
    $line = $envLines | Where-Object { $_ -match '^\s*TIMBRE_MASTER_KEY\s*=' } | Select-Object -First 1
    if (-not $line) {
        Report 'TIMBRE_MASTER_KEY' $false "not set - compose falls back to 32 zero bytes, a PUBLIC value"
    }
    else {
        $value = ($line -split '=', 2)[1].Trim().Trim('"').Trim("'")
        if ($value -eq $PUBLISHED_DEFAULT -or $value -eq '') {
            Report 'TIMBRE_MASTER_KEY' $false "is the published all-zero default. Anything encrypted under it is recoverable by anyone."
        }
        else {
            try {
                $len = [Convert]::FromBase64String($value).Length
                if ($len -eq 32) { Report 'TIMBRE_MASTER_KEY' $true "32 bytes, not the default" }
                else { Report 'TIMBRE_MASTER_KEY' $false "decodes to $len bytes; it must be 32" }
            }
            catch {
                Report 'TIMBRE_MASTER_KEY' $false "is not valid base64"
            }
        }
    }
}

Write-Host ""
if ($script:Failures -eq 0) {
    Write-Host "All checks passed. The shapes are right." -ForegroundColor Green
    Write-Host "Whether the PIN and password are CORRECT is a question only Hacienda answers:" -ForegroundColor DarkGray
    Write-Host "  docker compose exec api bun run test:sandbox" -ForegroundColor DarkGray
}
else {
    Write-Host "$($script:Failures) check(s) failed. The gate would not get past them." -ForegroundColor Red
}
Write-Host ""

exit ([Math]::Min($script:Failures, 1))
