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
    if ($major -lt 22) {
        throw "Node.js >= 22 is required (found v$verRaw)."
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

function Assert-NonReparseDirectory {
    param([string]$LiteralDir)
    if (-not (Test-Path -LiteralPath $LiteralDir -PathType Container)) {
        throw "Expected existing directory at $LiteralDir."
    }
    $item = Get-Item -LiteralPath $LiteralDir -Force
    if (-not $item.PSIsContainer) {
        throw "Path is not a directory: $LiteralDir"
    }
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Refusing operation on reparse-point directory: $LiteralDir"
    }
}

function Remove-NewInstallStagingDirs {
    param(
        [string]$PluginsRoot,
        [System.Collections.Generic.HashSet[string]]$PreExistingNames
    )
    if (-not (Test-Path -LiteralPath $PluginsRoot -PathType Container)) {
        return
    }
    Assert-NonReparseDirectory -LiteralDir $PluginsRoot
    $stagingDirs = @(Get-ChildItem -LiteralPath $PluginsRoot -Force -Directory -Filter '.install-*' -ErrorAction SilentlyContinue)
    foreach ($dir in $stagingDirs) {
        if ($null -ne $PreExistingNames -and $PreExistingNames.Contains($dir.Name)) {
            continue
        }
        if (($dir.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to remove reparse-point staging folder: $($dir.FullName)"
        }
        foreach ($nested in @(Get-ChildItem -LiteralPath $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue)) {
            if (($nested.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing to remove staging folder containing nested reparse point: $($nested.FullName)"
            }
        }
        Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Sync-InstalledPluginInPlace {
    param(
        [string]$SourceDir,
        [string]$PluginsRoot,
        [string]$ReportedTargetDir
    )
    Assert-NonReparseDirectory -LiteralDir $SourceDir
    Assert-NonReparseDirectory -LiteralDir $PluginsRoot

    $expectedTarget = [System.IO.Path]::GetFullPath((Join-Path $PluginsRoot 'token-governor'))
    $resolvedCandidate = if ([string]::IsNullOrWhiteSpace($ReportedTargetDir)) {
        ''
    } else {
        [System.IO.Path]::GetFullPath($ReportedTargetDir)
    }
    $leaf = Split-Path -Path $expectedTarget -Leaf
    if ($leaf -cne 'token-governor' -or [string]::IsNullOrWhiteSpace($resolvedCandidate) -or $resolvedCandidate -ine $expectedTarget) {
        throw "Refusing in-place sync: target '$ReportedTargetDir' did not match expected '$expectedTarget'."
    }
    Assert-NonReparseDirectory -LiteralDir $expectedTarget

    foreach ($entry in @(Get-ChildItem -LiteralPath $SourceDir -Recurse -Force)) {
        if (($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing in-place sync: reparse point detected in source bundle at $($entry.FullName)"
        }
    }
    foreach ($entry in @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force)) {
        if (($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing in-place sync: reparse point detected in installed target at $($entry.FullName)"
        }
    }

    $srcPrefixLen = ([System.IO.Path]::GetFullPath($SourceDir).TrimEnd('\', '/')).Length + 1
    $dstRootNorm = $expectedTarget.TrimEnd('\', '/')
    $expectedRelFiles = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $expectedRelDirs = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($srcDir in @(Get-ChildItem -LiteralPath $SourceDir -Recurse -Force -Directory)) {
        $relDir = $srcDir.FullName.Substring($srcPrefixLen).Replace('/', '\')
        [void]$expectedRelDirs.Add($relDir)
        $dstSubDir = Join-Path $expectedTarget $relDir
        if (-not (Test-Path -LiteralPath $dstSubDir)) {
            New-Item -ItemType Directory -Path $dstSubDir -Force | Out-Null
        }
        Assert-NonReparseDirectory -LiteralDir $dstSubDir
    }

    foreach ($srcFile in @(Get-ChildItem -LiteralPath $SourceDir -Recurse -Force -File)) {
        $relFile = $srcFile.FullName.Substring($srcPrefixLen).Replace('/', '\')
        [void]$expectedRelFiles.Add($relFile)
        $dstFile = Join-Path $expectedTarget $relFile
        $dstParent = Split-Path -Path $dstFile -Parent
        if (-not (Test-Path -LiteralPath $dstParent)) {
            New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
        }
        Assert-NonReparseDirectory -LiteralDir $dstParent
        $tmpFile = "$dstFile.tg-sync-$PID.tmp"
        try {
            [System.IO.File]::Copy($srcFile.FullName, $tmpFile, $true)
            [System.IO.File]::Move($tmpFile, $dstFile, $true)
        } finally {
            if (Test-Path -LiteralPath $tmpFile) {
                Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue
            }
        }
    }

    foreach ($dstFile in @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -File)) {
        $relDst = $dstFile.FullName.Substring($dstRootNorm.Length + 1).Replace('/', '\')
        if (-not $expectedRelFiles.Contains($relDst)) {
            Remove-Item -LiteralPath $dstFile.FullName -Force
        }
    }

    $dstDirsDesc = @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -Directory | Sort-Object { $_.FullName.Length } -Descending)
    foreach ($dstDir in $dstDirsDesc) {
        $relDstDir = $dstDir.FullName.Substring($dstRootNorm.Length + 1).Replace('/', '\')
        if (-not $expectedRelDirs.Contains($relDstDir)) {
            Assert-NonReparseDirectory -LiteralDir $dstDir.FullName
            Remove-Item -LiteralPath $dstDir.FullName -Recurse -Force
        }
    }
}

if ($Install) {
    $manifestObj = Get-Content -LiteralPath (Join-Path $PluginDir 'plugin.json') -Raw | ConvertFrom-Json
    $expectedVersion = [string]$manifestObj.version
    $preStatus = Get-InstalledPluginStatus -AgyExe $agyExe
    $wasEnabled = $false
    if ($preStatus.Installed -and $null -ne $preStatus.Entry -and $null -ne $preStatus.Entry.PSObject.Properties['enabled']) {
        $wasEnabled = [bool]$preStatus.Entry.enabled
    }

    $preStagingNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    if (Test-Path -LiteralPath $GlobalPluginsDir -PathType Container) {
        foreach ($d in @(Get-ChildItem -LiteralPath $GlobalPluginsDir -Force -Directory -Filter '.install-*' -ErrorAction SilentlyContinue)) {
            [void]$preStagingNames.Add($d.Name)
        }
    }

    Write-Host "[INFO] Installing plugin bundle (v$expectedVersion) from $PluginDir"
    if ($wasEnabled) {
        Write-Host '[INFO] Temporarily disabling token-governor before install to release Windows directory watchers...'
        $disOut = (& $agyExe plugin disable token-governor 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw "agy plugin disable token-governor failed (exit $LASTEXITCODE): $disOut"
        }
        Start-Sleep -Milliseconds 500
    }
    try {
        $instOut = (& $agyExe plugin install $PluginDir 2>&1 | Out-String).Trim()
        $instExit = $LASTEXITCODE
        if ($instExit -eq 0) {
            if ($instOut) {
                Write-Host $instOut
            }
        } elseif ($preStatus.Installed -and $instOut -match 'moving the installed plugin .* aside: rename .* Access is denied') {
            Write-Host '[INFO] Active IDE directory-watcher lock detected during folder rename; syncing validated plugin files in-place...'
            $entryPath = if ($null -ne $preStatus.Entry -and $null -ne $preStatus.Entry.PSObject.Properties['path']) {
                [string]$preStatus.Entry.path
            } else {
                ''
            }
            Sync-InstalledPluginInPlace -SourceDir $PluginDir -PluginsRoot $GlobalPluginsDir -ReportedTargetDir $entryPath
            Remove-NewInstallStagingDirs -PluginsRoot $GlobalPluginsDir -PreExistingNames $preStagingNames
            Write-Host '[OK] In-place validated plugin file sync completed and .install-* staging folders cleaned.'
        } else {
            Write-Warning "If Windows encountered a transient folder-rename lock, run: Remove-Item -Path `"$HOME\.gemini\config\plugins\.install-*`" -Recurse -Force"
            throw "agy plugin install failed (exit $instExit): $instOut"
        }
    } finally {
        try {
            Remove-NewInstallStagingDirs -PluginsRoot $GlobalPluginsDir -PreExistingNames $preStagingNames
        } catch {
            Write-Warning "Failed to clean up new .install-* staging folder: $($_.Exception.Message)"
        }
        if ($wasEnabled) {
            $enOut = (& $agyExe plugin enable token-governor 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) {
                throw "agy plugin enable token-governor failed in finally block (exit $LASTEXITCODE): $enOut"
            }
            Write-Host '[OK] token-governor re-enabled.'
        }
    }
    $post = Get-InstalledPluginStatus -AgyExe $agyExe
    if (-not $post.Installed) {
        throw 'Plugin install finished, but token-governor was not found in agy plugin list --json.'
    }
    $installedVersion = if ($null -ne $post.Entry -and $null -ne $post.Entry.PSObject.Properties['version']) {
        [string]$post.Entry.version
    } else {
        ''
    }
    if ($installedVersion -cne $expectedVersion) {
        throw "Installed token-governor version mismatch in agy plugin list --json (expected '$expectedVersion', got '$installedVersion')."
    }
    Write-Host "[OK] token-governor v$installedVersion installed and verified in agy plugin list --json."
}
