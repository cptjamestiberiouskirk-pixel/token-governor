#Requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Install,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

if ($Install -and $Uninstall) {
    throw 'Pass either -Install or -Uninstall, not both.'
}

if (-not $Check -and -not $Install -and -not $Uninstall) {
    $Check = $true
}

$RepoRoot = $PSScriptRoot
$PluginDir = Join-Path $RepoRoot 'plugins\token-governor'
$TestFile = Join-Path $RepoRoot 'tests\token-governor.test.js'
$GlobalPluginsDir = Join-Path $HOME '.gemini\config\plugins'

function Resolve-AgyPath {
    $cmd = Get-Command 'agy' -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and $cmd.Source) {
        return $cmd.Source
    }
    $fallback = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    if (Test-Path -LiteralPath $fallback) {
        return $fallback
    }
    throw 'Could not locate agy CLI on PATH or at %LOCALAPPDATA%\agy\bin\agy.exe.'
}

function Resolve-NodePath {
    $cmd = Get-Command 'node' -ErrorAction SilentlyContinue
    if ($null -eq $cmd -or -not $cmd.Source) {
        throw 'Could not locate node on PATH.'
    }
    $verRaw = (& $cmd.Source -p 'process.versions.node').Trim()
    if ($LASTEXITCODE -ne 0) {
        throw 'Failed to query Node.js version.'
    }
    $major = [int]($verRaw.Split('.')[0])
    if ($major -lt 20) {
        throw "Node.js >= 20 is required (found v$verRaw)."
    }
    return @{ Path = $cmd.Source; Version = $verRaw }
}

function Get-ComponentCount {
    param($Value)
    if ($null -eq $Value) { return 0 }
    if ($Value -is [bool]) { return $(if ($Value) { 1 } else { 0 }) }
    if ($Value -is [int] -or $Value -is [long]) { return [int]$Value }
    if ($Value -is [string]) {
        $parsed = 0
        if ([int]::TryParse($Value, [ref]$parsed)) { return $parsed }
        return $(if ($Value.Length -gt 0) { 1 } else { 0 })
    }
    if ($Value -is [System.Collections.IDictionary]) { return $Value.Count }
    if ($Value -is [System.Collections.IEnumerable]) { return @($Value).Count }
    return 1
}

function Test-PureAsciiAndCrlf {
    $files = Get-ChildItem -LiteralPath $RepoRoot -Recurse -File | Where-Object {
        $rel = $_.FullName.Substring($RepoRoot.Length).TrimStart('\', '/')
        $rel -notlike '.git\*' -and
        $rel -notlike '.scratch*' -and
        $rel -notlike 'scratch\*' -and
        $rel -notlike 'node_modules\*' -and
        $_.Extension -notin @('.tmp', '.log')
    }

    foreach ($f in $files) {
        $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
        for ($i = 0; $i -lt $bytes.Length; $i++) {
            if ($bytes[$i] -gt 0x7F) {
                throw ("Non-ASCII byte 0x{0:X2} at offset {1} in {2}" -f $bytes[$i], $i, $f.FullName)
            }
        }
    }

    $selfPath = Join-Path $RepoRoot 'install.ps1'
    $selfBytes = [System.IO.File]::ReadAllBytes($selfPath)
    $crlfCount = 0
    for ($i = 0; $i -lt $selfBytes.Length; $i++) {
        if ($selfBytes[$i] -eq 0x0A) {
            if ($i -eq 0 -or $selfBytes[$i - 1] -ne 0x0D) {
                throw "Bare LF line ending detected at byte offset $i in $selfPath (CRLF required)."
            }
            $crlfCount++
        } elseif ($selfBytes[$i] -eq 0x0D) {
            if (($i + 1) -ge $selfBytes.Length -or $selfBytes[$i + 1] -ne 0x0A) {
                throw "Bare CR line ending detected at byte offset $i in $selfPath (CRLF required)."
            }
        }
    }
    if ($crlfCount -eq 0) {
        throw "No CRLF line endings found in $selfPath."
    }
    Write-Host "[OK] Pure ASCII verified across $($files.Count) repository files; install.ps1 uses strict CRLF ($crlfCount lines)."
}

function Test-EnvironmentHardening {
    $userVal = [Environment]::GetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', 'User')
    $machineVal = [Environment]::GetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', 'Machine')
    if ($userVal -ne '1' -and $machineVal -ne '1') {
        Write-Warning "NoDefaultCurrentDirectoryInExePath is not set to '1' at User or Machine scope. Remediate with: [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')"
    } else {
        Write-Host "[OK] NoDefaultCurrentDirectoryInExePath=1 confirmed in persistent Windows environment."
    }

    if (Test-Path -LiteralPath $GlobalPluginsDir) {
        $locks = @(Get-ChildItem -LiteralPath $GlobalPluginsDir -Force -Directory -Filter '.install-*' -ErrorAction SilentlyContinue)
        if ($locks.Count -gt 0) {
            $names = ($locks | ForEach-Object { $_.Name }) -join ', '
            Write-Warning "Stale plugin staging folder(s) detected in ${GlobalPluginsDir}: $names. Clean up with: Remove-Item -Path `"$HOME\.gemini\config\plugins\.install-*`" -Recurse -Force"
        } else {
            Write-Host "[OK] Zero stale .install-* staging lock directories in $GlobalPluginsDir."
        }
    }
}

function Get-InstalledPluginStatus {
    param([string]$AgyExe)
    $raw = (& $AgyExe plugin list --json 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "agy plugin list --json failed (exit $LASTEXITCODE): $raw"
    }
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return @{ Installed = $false; TotalCount = 0; Entry = $null }
    }
    $parsed = $raw | ConvertFrom-Json
    $items = if ($parsed -is [System.Collections.IEnumerable] -and $parsed -isnot [string] -and $null -eq $parsed.PSObject.Properties['plugins']) {
        @($parsed)
    } elseif ($null -ne $parsed.PSObject.Properties['plugins']) {
        @($parsed.plugins)
    } else {
        @($parsed)
    }

    $match = $null
    foreach ($item in $items) {
        if ($null -eq $item) { continue }
        $itemName = if ($null -ne $item.PSObject.Properties['name']) { [string]$item.name } else { '' }
        $itemId = if ($null -ne $item.PSObject.Properties['id']) { [string]$item.id } else { '' }
        $itemPath = if ($null -ne $item.PSObject.Properties['path']) { [string]$item.path } else { '' }
        $leaf = if ($itemPath) { Split-Path ($itemPath -replace '/', '\') -Leaf } else { '' }
        if ($itemName -eq 'token-governor' -or $itemId -eq 'token-governor' -or $leaf -eq 'token-governor') {
            $match = $item
            break
        }
    }

    return @{
        Installed  = ($null -ne $match)
        TotalCount = $items.Count
        Entry      = $match
    }
}

function Invoke-Checks {
    param([string]$AgyExe, [hashtable]$NodeInfo)
    Write-Host "[INFO] Runtime: Node.js v$($NodeInfo.Version), agy CLI at $AgyExe"

    Test-PureAsciiAndCrlf
    Test-EnvironmentHardening

    if (-not (Test-Path -LiteralPath $TestFile)) {
        throw "Test suite missing at $TestFile"
    }
    Write-Host "[INFO] Running automated test suite: node --test $TestFile"
    & $NodeInfo.Path --test $TestFile
    if ($LASTEXITCODE -ne 0) {
        throw "node --test failed with exit code $LASTEXITCODE."
    }
    Write-Host "[OK] node --test passed."

    Write-Host "[INFO] Running strict plugin validation: agy plugin validate `"$PluginDir`" --strict --json"
    $valRaw = (& $AgyExe plugin validate $PluginDir --strict --json 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "agy plugin validate --strict --json failed (exit $LASTEXITCODE): $valRaw"
    }
    $val = $valRaw | ConvertFrom-Json
    if ($null -ne $val.PSObject.Properties['valid'] -and $val.valid -eq $false) {
        throw "Plugin validation reported valid=false: $valRaw"
    }
    $findings = if ($null -ne $val.PSObject.Properties['findings'] -and $null -ne $val.findings) { @($val.findings) } else { @() }
    if ($findings.Count -ne 0) {
        throw "Strict validation returned $($findings.Count) finding(s): $valRaw"
    }
    if ($null -eq $val.PSObject.Properties['components'] -or $null -eq $val.components) {
        throw "Validation output missing components summary: $valRaw"
    }
    $agentsCount = Get-ComponentCount $val.components.agents
    $hooksCount = Get-ComponentCount $val.components.hooks
    $rulesCount = Get-ComponentCount $val.components.rules
    if ($agentsCount -ne 2 -or $hooksCount -ne 1 -or $rulesCount -ne 1) {
        throw "Unexpected component counts (expected agents=2, hooks=1, rules=1; got agents=$agentsCount, hooks=$hooksCount, rules=$rulesCount)."
    }
    Write-Host "[OK] agy plugin validate --strict --json passed (findings=0, agents=$agentsCount, hooks=$hooksCount, rules=$rulesCount)."

    $status = Get-InstalledPluginStatus -AgyExe $AgyExe
    Write-Host "[OK] agy plugin list --json succeeded (installed=$($status.Installed), totalPlugins=$($status.TotalCount))."
}

$nodeInfo = Resolve-NodePath
$agyExe = Resolve-AgyPath

if ($Uninstall) {
    Write-Host "[INFO] Uninstalling global plugin: token-governor"
    & $agyExe plugin uninstall token-governor
    if ($LASTEXITCODE -ne 0) {
        throw "agy plugin uninstall token-governor failed with exit code $LASTEXITCODE."
    }
    $post = Get-InstalledPluginStatus -AgyExe $agyExe
    if ($post.Installed) {
        throw 'token-governor still appears in agy plugin list --json after uninstall.'
    }
    Write-Host "[OK] token-governor uninstalled cleanly."
    exit 0
}

Invoke-Checks -AgyExe $agyExe -NodeInfo $nodeInfo

if ($Install) {
    Write-Host "[INFO] Installing plugin bundle from $PluginDir"
    $instOut = (& $agyExe plugin install $PluginDir 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "If Windows encountered a transient folder-rename lock, run: Remove-Item -Path `"$HOME\.gemini\config\plugins\.install-*`" -Recurse -Force"
        throw "agy plugin install failed (exit $LASTEXITCODE): $instOut"
    }
    if ($instOut) {
        Write-Host $instOut
    }
    $post = Get-InstalledPluginStatus -AgyExe $agyExe
    if (-not $post.Installed) {
        throw 'agy plugin install exited 0, but token-governor was not found in agy plugin list --json.'
    }
    Write-Host "[OK] token-governor installed and verified in agy plugin list --json."
}
