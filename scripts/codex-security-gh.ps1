#Requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$Status,
    [switch]$ConfigureEnvironment,
    [switch]$UseApiKeyFromEnv,
    [switch]$RunAndWatch,
    [ValidateSet('standard', 'deep')]
    [string]$Mode = 'standard',
    [ValidateSet('auto', 'daybreak_blue', 'standard', 'daybreak_red')]
    [string]$CyberAccessProgram = 'auto',
    [ValidateSet('high', 'xhigh')]
    [string]$Effort = 'high',
    [string]$Repo = 'cptjamestiberiouskirk-pixel/token-governor',
    [string]$EnvironmentName = 'codex-security'
)

$ErrorActionPreference = 'Stop'

if (-not $Status -and -not $ConfigureEnvironment -and -not $RunAndWatch) {
    $Status = $true
}

$GhCmd = Get-Command 'gh' -ErrorAction SilentlyContinue
if ($null -eq $GhCmd -or -not $GhCmd.Source) {
    throw 'Could not locate GitHub CLI (gh) on PATH.'
}
$GhExe = $GhCmd.Source
$CodexAuthPath = Join-Path $HOME '.codex\auth.json'

function Get-EnvironmentState {
    $envJson = $null
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $raw = (& $GhExe api "/repos/$Repo/environments/$EnvironmentName" 2>$null | Out-String).Trim()
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($code -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) {
        return @{ Exists = $false; CustomBranchPolicy = $false; Branches = @(); Secrets = @() }
    }
    $envJson = $raw | ConvertFrom-Json
    $customPolicy = $false
    if ($null -ne $envJson.PSObject.Properties['deployment_branch_policy'] -and $null -ne $envJson.deployment_branch_policy) {
        $customPolicy = [bool]$envJson.deployment_branch_policy.custom_branch_policies
    }

    $branches = @()
    if ($customPolicy) {
        $polRaw = (& $GhExe api "/repos/$Repo/environments/$EnvironmentName/deployment-branch-policies" 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($polRaw)) {
            $pol = $polRaw | ConvertFrom-Json
            if ($null -ne $pol.PSObject.Properties['branch_policies']) {
                $branches = @($pol.branch_policies | ForEach-Object { [string]$_.name })
            }
        }
    }

    $secRaw = (& $GhExe secret list --repo $Repo --env $EnvironmentName --json name,updatedAt 2>$null | Out-String).Trim()
    $secrets = @()
    if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($secRaw)) {
        $secrets = @($secRaw | ConvertFrom-Json)
    }

    return @{
        Exists             = $true
        CustomBranchPolicy = $customPolicy
        Branches           = $branches
        Secrets            = $secrets
    }
}

function Show-Status {
    Write-Host "[INFO] Repository: $Repo | Environment: $EnvironmentName"

    if (Test-Path -LiteralPath $CodexAuthPath) {
        $authObj = Get-Content -LiteralPath $CodexAuthPath -Raw | ConvertFrom-Json
        $modeLabel = if ($null -ne $authObj.PSObject.Properties['auth_mode']) { [string]$authObj.auth_mode } else { 'unknown' }
        $hasTokens = ($null -ne $authObj.PSObject.Properties['tokens'] -and $null -ne $authObj.tokens -and [bool]$authObj.tokens.access_token)
        Write-Host "[INFO] Local ~/.codex/auth.json: present (auth_mode=$modeLabel, hasOAuthTokens=$hasTokens)"
    } else {
        Write-Host "[INFO] Local ~/.codex/auth.json: not found"
    }

    $state = Get-EnvironmentState
    if (-not $state.Exists) {
        Write-Host "[INFO] GitHub Environment '$EnvironmentName': NOT CREATED YET"
    } else {
        $branchList = if ($state.Branches.Count -gt 0) { $state.Branches -join ', ' } else { '<none>' }
        $secretList = if ($state.Secrets.Count -gt 0) { ($state.Secrets | ForEach-Object { "$($_.name) (updated $($_.updatedAt))" }) -join ', ' } else { '<none>' }
        Write-Host "[INFO] GitHub Environment '$EnvironmentName': exists (customBranchPolicy=$($state.CustomBranchPolicy), allowedBranches=[$branchList])"
        Write-Host "[INFO] Environment secrets: $secretList"
    }

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $runsRaw = (& $GhExe run list --repo $Repo --workflow codex-security.yml --limit 3 --json databaseId,status,conclusion,createdAt,headSha,url 2>$null | Out-String).Trim()
    $runsCode = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($runsCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($runsRaw)) {
        $runs = @($runsRaw | ConvertFrom-Json)
        Write-Host "[INFO] Recent codex-security.yml runs: $($runs.Count)"
        foreach ($r in $runs) {
            Write-Host ("  - Run #{0}: status={1}, conclusion={2}, sha={3}, created={4}" -f $r.databaseId, $r.status, $r.conclusion, ([string]$r.headSha).Substring(0, [Math]::Min(7, ([string]$r.headSha).Length)), $r.createdAt)
        }
    } else {
        Write-Host "[INFO] Workflow codex-security.yml has no recorded runs yet on $Repo."
    }
}

if ($ConfigureEnvironment) {
    Write-Host "[INFO] Creating/locking GitHub Environment '$EnvironmentName' to branch 'main' BEFORE uploading credentials..."
    $envBody = '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
    $envBody | & $GhExe api -X PUT "/repos/$Repo/environments/$EnvironmentName" --input - | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to create or update environment '$EnvironmentName' on $Repo."
    }

    $existing = Get-EnvironmentState
    if ('main' -notin $existing.Branches) {
        '{"name":"main","type":"branch"}' | & $GhExe api -X POST "/repos/$Repo/environments/$EnvironmentName/deployment-branch-policies" --input - | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to add 'main' branch policy to environment '$EnvironmentName'."
        }
    }

    $verified = Get-EnvironmentState
    if (-not $verified.Exists -or -not $verified.CustomBranchPolicy -or ('main' -notin $verified.Branches)) {
        throw "Environment '$EnvironmentName' branch restriction verification failed; refusing to upload secret."
    }
    Write-Host "[OK] Environment '$EnvironmentName' verified locked to branches: [$($verified.Branches -join ', ')]."

    if ($UseApiKeyFromEnv) {
        $apiKey = [Environment]::GetEnvironmentVariable('CODEX_SECURITY_API_KEY')
        if ([string]::IsNullOrWhiteSpace($apiKey)) {
            $apiKey = [Environment]::GetEnvironmentVariable('OPENAI_API_KEY')
        }
        if ([string]::IsNullOrWhiteSpace($apiKey)) {
            throw 'Set $env:CODEX_SECURITY_API_KEY or $env:OPENAI_API_KEY in this shell before passing -UseApiKeyFromEnv.'
        }
        $apiKey.Trim() | & $GhExe secret set CODEX_SECURITY_API_KEY --repo $Repo --env $EnvironmentName
        if ($LASTEXITCODE -ne 0) {
            throw 'Failed to set CODEX_SECURITY_API_KEY in GitHub Environment.'
        }
        Write-Host "[OK] Uploaded CODEX_SECURITY_API_KEY to environment '$EnvironmentName'."
    } else {
        if (-not (Test-Path -LiteralPath $CodexAuthPath)) {
            throw "Local ChatGPT/Codex login file not found at $CodexAuthPath. Run 'codex login' first or use -UseApiKeyFromEnv."
        }
        $rawBytes = [System.IO.File]::ReadAllBytes($CodexAuthPath)
        $b64 = [Convert]::ToBase64String($rawBytes)
        $b64 | & $GhExe secret set CODEX_AUTH_JSON_B64 --repo $Repo --env $EnvironmentName
        if ($LASTEXITCODE -ne 0) {
            throw 'Failed to set CODEX_AUTH_JSON_B64 in GitHub Environment.'
        }
        Write-Host "[OK] Uploaded local ~/.codex/auth.json as CODEX_AUTH_JSON_B64 to environment '$EnvironmentName' (zero secret bytes printed)."
    }
}

if ($RunAndWatch) {
    $checkState = Get-EnvironmentState
    $secretNames = @($checkState.Secrets | ForEach-Object { [string]$_.name })
    if (-not $checkState.Exists -or (('CODEX_AUTH_JSON_B64' -notin $secretNames) -and ('CODEX_SECURITY_API_KEY' -notin $secretNames))) {
        throw "Environment '$EnvironmentName' has no CODEX_AUTH_JSON_B64 or CODEX_SECURITY_API_KEY secret configured yet. Run with -ConfigureEnvironment first."
    }

    $startedAfter = (Get-Date).ToUniversalTime().AddSeconds(-5)
    Write-Host "[INFO] Triggering codex-security.yml on main (mode=$Mode, cyber_access_program=$CyberAccessProgram, effort=$Effort)..."
    & $GhExe workflow run codex-security.yml --repo $Repo --ref main `
        -f "mode=$Mode" `
        -f "cyber_access_program=$CyberAccessProgram" `
        -f "effort=$Effort"
    if ($LASTEXITCODE -ne 0) {
        throw 'gh workflow run codex-security.yml failed.'
    }

    $runId = $null
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 3
        $listRaw = (& $GhExe run list --repo $Repo --workflow codex-security.yml --event workflow_dispatch --limit 5 --json databaseId,createdAt,url | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($listRaw)) {
            $candidates = @($listRaw | ConvertFrom-Json)
            foreach ($c in $candidates) {
                $createdUtc = ([DateTimeOffset]::Parse([string]$c.createdAt)).UtcDateTime
                if ($createdUtc -ge $startedAfter) {
                    $runId = $c.databaseId
                    Write-Host "[INFO] Watching run #$runId ($($c.url))..."
                    break
                }
            }
        }
        if ($null -ne $runId) { break }
    }

    if ($null -eq $runId) {
        throw 'Dispatched workflow, but could not locate the new run ID within 60 seconds.'
    }

    & $GhExe run watch $runId --repo $Repo --interval 10
    $logOut = (& $GhExe run view $runId --repo $Repo --log 2>&1 | Out-String)
    $startMarker = '=== CODEX_SECURITY_DIGEST_START ==='
    $endMarker = '=== CODEX_SECURITY_DIGEST_END ==='
    $sIdx = $logOut.IndexOf($startMarker)
    $eIdx = $logOut.IndexOf($endMarker)
    if ($sIdx -ge 0 -and $eIdx -gt $sIdx) {
        Write-Host ''
        Write-Host $logOut.Substring($sIdx, ($eIdx - $sIdx) + $endMarker.Length)
    } else {
        Write-Host "[INFO] Run #$runId finished; view full details with: gh run view $runId --repo $Repo"
    }
}

if ($Status -and -not $ConfigureEnvironment -and -not $RunAndWatch) {
    Show-Status
}
