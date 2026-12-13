<#
.SYNOPSIS
  The unattended load-and-failure run. PowerShell port of overnight.sh.

.DESCRIPTION
  Writes one report per phase into .\load-runs\ and a summary at the end. Exits
  non-zero if ANY phase failed, so the morning's first question -- "did it
  hold?" -- is answered by $LASTEXITCODE without reading anything.

  ## Why this exists next to overnight.sh

  `bash` on a default Windows 11 box resolves to C:\Windows\System32\bash.exe,
  which is WSL -- a different filesystem view (G:\code\timbre is /mnt/g/...) and
  potentially a different Docker context. Running the .sh through it looks like
  it should work and then does not, which is worse than not having it. This
  script is native: no bash, no WSL, no path translation.

  The .sh remains the reference for Linux and macOS. The two are kept in step by
  hand; if you change one, change the other.

  ## Why it restarts the stub between phases

  Twice during development a phase reported success over a fault that never
  fired, because the stub container was still serving the code it had been
  started with. A restart per phase costs a second and removes the entire class
  of "the harness was stale" result -- the one kind of green light that is worse
  than a red one.

  ## Why each phase gets its own branch code

  Numbering is per (issuer, environment, branch, terminal, document type). A
  phase with its own branch has its own sequences, so a gap or a collision it
  reports is its own and cannot be inherited from the phase before it.

  ## Do not run the database integration suite while this is running

  `RUN_DATABASE_INTEGRATION_TESTS=true bun test` wipes electronic_invoices
  wholesale. Doing that mid-phase deletes the rows the phase is about to
  adjudicate, and every fiscal invariant then holds vacuously over an empty
  table. The driver fails a run whose accepted creates left no rows behind, so
  this is caught rather than believed -- but the phase is still wasted.

  ## Nothing here reaches Hacienda

  Every phase runs against compose.load.yaml, whose only substitution is the
  three Hacienda addresses. Volume is driven at Timbre's own stub.

.PARAMETER SoakTotal
  Documents for the final soak phase. Lower it to shorten an overnight run.

.EXAMPLE
  .\scripts\overnight.ps1
.EXAMPLE
  .\scripts\overnight.ps1 -SoakTotal 5000
#>

[CmdletBinding()]
param(
    [int]$SoakTotal = 20000
)

$ErrorActionPreference = 'Continue'

# Repo root, regardless of where this was invoked from.
Set-Location (Split-Path -Parent $PSScriptRoot)

$Compose = @('compose', '-f', 'compose.yaml', '-f', 'compose.load.yaml')
$Reports = '.\load-runs'
if (-not (Test-Path $Reports)) { New-Item -ItemType Directory -Path $Reports | Out-Null }

$stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH-mm-ssZ')
$Summary = Join-Path $Reports "overnight-$stamp.md"
$script:Failed = 0

function Say([string]$Text) {
    Write-Host $Text
    Add-Content -Path $Summary -Value $Text -Encoding utf8
}

function Invoke-Phase {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )

    Write-Host ">>> phase: $Name" -ForegroundColor Cyan

    # A fresh stub per phase: same code, no inherited state, no inherited policy.
    & docker @Compose restart hacienda-stub 2>&1 | Out-Null
    Start-Sleep -Seconds 3

    $log = Join-Path $Reports ".$Name.log"
    & docker @Arguments 2>&1 | Out-File -FilePath $log -Encoding utf8
    $code = $LASTEXITCODE

    if ($code -eq 0) {
        Say "| ``$Name`` | pass | - |"
    }
    else {
        $script:Failed = 1
        $why = Select-String -Path $log -Pattern '"message":"([A-Z][A-Z ]*)"' |
            Select-Object -First 1 |
            ForEach-Object { $_.Matches[0].Groups[1].Value }
        if ([string]::IsNullOrWhiteSpace($why)) { $why = "see .$Name.log" }
        Say "| ``$Name`` | **FAIL** | $why |"
    }
}

Say '# Overnight run'
Say ''
Say "Started $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))."
Say ''
Say '| phase | verdict | detail |'
Say '| --- | --- | --- |'

# 1. The failure suite first: it is the fastest and the most likely to reveal a
#    broken harness, and there is no point spending an hour on load if the
#    pipeline cannot survive a 500.
Invoke-Phase -Name 'chaos' -Arguments ($Compose + @('run', '--rm', 'chaos'))

# 2. Baseline at the SHIPPED rate limit, deliberately. This is the only phase
#    that measures what a default deployment actually does, ceiling included.
Invoke-Phase -Name 'load-baseline' -Arguments ($Compose + @(
        'run', '--rm',
        '-e', 'LOAD_TOTAL=500',
        '-e', 'LOAD_CONCURRENCY=8',
        '-e', 'LOAD_DOCUMENT_TYPES=FE',
        '-e', 'LOAD_BRANCH_CODE=930',
        '-e', 'LOAD_TERMINAL_CODE=93001',
        'loadgen'))

# 3. The whole document family, so numbering is contended on four sequences at
#    once rather than one. From here on the project rate limit is raised: the
#    seeded 1000-per-60s ceiling is ~17 req/s, and a phase that spends the night
#    measuring a limiter learns nothing about the database or the row lock.
#    Every raised report says so in its own configuration section.
Invoke-Phase -Name 'load-family' -Arguments ($Compose + @(
        'run', '--rm',
        '-e', 'LOAD_TOTAL=1000',
        '-e', 'LOAD_CONCURRENCY=16',
        '-e', 'LOAD_DOCUMENT_TYPES=FE,TE,NC,ND',
        '-e', 'LOAD_BRANCH_CODE=931',
        '-e', 'LOAD_TERMINAL_CODE=93101',
        '-e', 'LOAD_RAISE_RATE_LIMIT=1000000',
        'loadgen'))

# 4. High contention on ONE sequence. This is the phase that actually attacks
#    the `SELECT ... FOR UPDATE`, because every request wants the same row.
Invoke-Phase -Name 'load-contention' -Arguments ($Compose + @(
        'run', '--rm',
        '-e', 'LOAD_TOTAL=2000',
        '-e', 'LOAD_CONCURRENCY=48',
        '-e', 'LOAD_DOCUMENT_TYPES=FE',
        '-e', 'LOAD_BRANCH_CODE=932',
        '-e', 'LOAD_TERMINAL_CODE=93201',
        '-e', 'LOAD_DRAIN_TIMEOUT_MS=1800000',
        '-e', 'LOAD_RAISE_RATE_LIMIT=1000000',
        'loadgen'))

# 5. Sustained load with a Hacienda misbehaving throughout: slow, and dropping
#    or declining a share of submissions. That combination is what a bad
#    afternoon actually looks like, and neither driver tests it alone.
#
#    The faults go in through LOAD_STUB_POLICY, which the driver applies to the
#    stub's control endpoint and then VERIFIES actually fired. Passing STUB_*
#    here instead does nothing at all -- those are read by the stub container at
#    its own startup, not by this one -- and the first version of this phase did
#    exactly that and reported PASSED against a Hacienda that behaved perfectly.
#
#    The backslashes are not decoration. Windows PowerShell hands a native .exe
#    a flattened command line, and unescaped double quotes inside an argument
#    are stripped on the way -- the stub would receive {latencyMs:150,...},
#    refuse it as malformed JSON, and the phase would die at the control call.
$faultPolicy = 'LOAD_STUB_POLICY={\"latencyMs\":150,\"submitLostRate\":0.05,\"submitThrottleRate\":0.05,\"queryErrorRate\":0.1,\"processingQueries\":2}'
Invoke-Phase -Name 'load-under-faults' -Arguments ($Compose + @(
        'run', '--rm',
        '-e', 'LOAD_TOTAL=1000',
        '-e', 'LOAD_CONCURRENCY=16',
        '-e', 'LOAD_DOCUMENT_TYPES=FE,TE',
        '-e', 'LOAD_BRANCH_CODE=933',
        '-e', 'LOAD_TERMINAL_CODE=93301',
        '-e', 'LOAD_DRAIN_TIMEOUT_MS=1800000',
        '-e', 'LOAD_RAISE_RATE_LIMIT=1000000',
        '-e', $faultPolicy,
        'loadgen'))

# 6. A soak: the same shape as the baseline but long, to surface anything that
#    only appears with time -- a leaking connection, an unbounded cache, a
#    sequence counter that drifts.
Invoke-Phase -Name 'load-soak' -Arguments ($Compose + @(
        'run', '--rm',
        '-e', "LOAD_TOTAL=$SoakTotal",
        '-e', 'LOAD_CONCURRENCY=12',
        '-e', 'LOAD_DOCUMENT_TYPES=FE,TE,NC,ND',
        '-e', 'LOAD_BRANCH_CODE=934',
        '-e', 'LOAD_TERMINAL_CODE=93401',
        '-e', 'LOAD_DRAIN_TIMEOUT_MS=3600000',
        '-e', 'LOAD_RAISE_RATE_LIMIT=1000000',
        'loadgen'))

Say ''
Say "Finished $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))."
Say ''
if ($script:Failed -eq 0) {
    Say '**Every phase held.** Per-phase reports are the `load-*.md` and `chaos-*.md` files next to this one.'
}
else {
    Say '**At least one phase failed.** Read its report before anything else; the `.log` files hold the raw driver output.'
}

exit $script:Failed
