#Requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$InstallClaude,
    [switch]$UninstallClaude,
    [switch]$SkipAgy
)

$ErrorActionPreference = 'Stop'

if ($Install -and $Uninstall) {
    throw 'Pass either -Install or -Uninstall, not both.'
}
if ($InstallClaude -and $UninstallClaude) {
    throw 'Pass either -InstallClaude or -UninstallClaude, not both.'
}
if (($Install -or $InstallClaude) -and ($Uninstall -or $UninstallClaude)) {
    throw 'Do not combine install and uninstall switches in the same invocation.'
}
if ($SkipAgy -and ($Install -or $Uninstall)) {
    throw 'Cannot combine -SkipAgy with -Install or -Uninstall.'
}

if (-not $Check -and -not $Install -and -not $Uninstall -and -not $InstallClaude -and -not $UninstallClaude) {
    $Check = $true
}

$RepoRoot = $PSScriptRoot
$PluginDir = Join-Path $RepoRoot 'plugins' 'token-governor'
$ClaudePluginDir = Join-Path $RepoRoot 'plugins' 'token-governor-claude'
$TestFile = Join-Path $RepoRoot 'tests' 'token-governor.test.js'
$ClaudeTestFile = Join-Path $RepoRoot 'tests' 'token-governor-claude.test.js'
$DashboardTestFile = Join-Path $RepoRoot 'tests' 'dashboard.test.js'
$GlobalPluginsDir = Join-Path $HOME '.gemini' 'config' 'plugins'

function Resolve-AgyPath {
    param([switch]$Optional)
    $cmd = Get-Command 'agy' -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and $cmd.Source) {
        return $cmd.Source
    }
    if ($IsWindows -and -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $fallback = Join-Path $env:LOCALAPPDATA 'agy' 'bin' 'agy.exe'
        if (Test-Path -LiteralPath $fallback) {
            return $fallback
        }
    }
    if ($Optional) {
        return $null
    }
    throw 'Could not locate agy CLI on PATH or at %LOCALAPPDATA%\agy\bin\agy.exe.'
}

function Resolve-ClaudePath {
    param([switch]$Required)
    $cmd = Get-Command 'claude' -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and $cmd.Source) {
        return $cmd.Source
    }
    $claudeLeaf = if ($IsWindows) { 'claude.exe' } else { 'claude' }
    $fallback = Join-Path $HOME '.local' 'bin' $claudeLeaf
    if (Test-Path -LiteralPath $fallback) {
        return $fallback
    }
    if ($Required) {
        throw "Could not locate claude CLI on PATH or at ~/.local/bin/$claudeLeaf."
    }
    return $null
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
    $rootFull = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/')
    $files = @(Get-ChildItem -LiteralPath $RepoRoot -Recurse -File -Force | Where-Object {
        $rel = [System.IO.Path]::GetRelativePath($rootFull, $_.FullName).Replace('\', '/')
        $rel -ne '.git' -and
        $rel -notlike '.git/*' -and
        $rel -notlike '.scratch/*' -and
        $rel -notlike '.scratch*' -and
        $rel -notlike 'scratch/*' -and
        $rel -notlike 'node_modules/*' -and
        $_.Extension -notin @('.tmp', '.log')
    })

    foreach ($f in $files) {
        $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
        for ($i = 0; $i -lt $bytes.Length; $i++) {
            if ($bytes[$i] -gt 0x7F) {
                throw ("Non-ASCII byte 0x{0:X2} at offset {1} in {2}" -f $bytes[$i], $i, $f.FullName)
            }
        }
    }

    $ps1Files = @($files | Where-Object { $_.Extension -ieq '.ps1' } | Sort-Object FullName)
    if ($ps1Files.Count -eq 0) {
        throw 'No .ps1 files found in repository for CRLF verification.'
    }
    $ps1Summaries = [System.Collections.Generic.List[string]]::new()
    foreach ($ps1 in $ps1Files) {
        $ps1Bytes = [System.IO.File]::ReadAllBytes($ps1.FullName)
        $crlfCount = 0
        for ($i = 0; $i -lt $ps1Bytes.Length; $i++) {
            if ($ps1Bytes[$i] -eq 0x0A) {
                if ($i -eq 0 -or $ps1Bytes[$i - 1] -ne 0x0D) {
                    throw "Bare LF line ending detected at byte offset $i in $($ps1.FullName) (CRLF required)."
                }
                $crlfCount++
            } elseif ($ps1Bytes[$i] -eq 0x0D) {
                if (($i + 1) -ge $ps1Bytes.Length -or $ps1Bytes[$i + 1] -ne 0x0A) {
                    throw "Bare CR line ending detected at byte offset $i in $($ps1.FullName) (CRLF required)."
                }
            }
        }
        if ($crlfCount -eq 0) {
            throw "No CRLF line endings found in $($ps1.FullName)."
        }
        $ps1Rel = [System.IO.Path]::GetRelativePath($rootFull, $ps1.FullName).Replace('\', '/')
        $ps1Summaries.Add("$ps1Rel ($crlfCount lines)")
    }
    Write-Host "[OK] Pure ASCII verified across $($files.Count) repository files; strict CRLF verified on $($ps1Files.Count) PowerShell script(s): $($ps1Summaries -join ', ')."
}

function Test-EnvironmentHardening {
    if ($IsWindows) {
        $userVal = [Environment]::GetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', 'User')
        $machineVal = [Environment]::GetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', 'Machine')
        if ($userVal -ne '1' -and $machineVal -ne '1') {
            Write-Warning "NoDefaultCurrentDirectoryInExePath is not set to '1' at User or Machine scope. Remediate with: [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')"
        } else {
            Write-Host "[OK] NoDefaultCurrentDirectoryInExePath=1 confirmed in persistent Windows environment."
        }
    } else {
        Write-Host "[OK] Non-Windows platform detected; skipping Windows NoDefaultCurrentDirectoryInExePath check."
    }

    if (Test-Path -LiteralPath $GlobalPluginsDir) {
        $locks = @(Get-ChildItem -LiteralPath $GlobalPluginsDir -Force -Directory -Filter '.install-*' -ErrorAction SilentlyContinue)
        if ($locks.Count -gt 0) {
            $names = ($locks | ForEach-Object { $_.Name }) -join ', '
            $cleanGlob = Join-Path $GlobalPluginsDir '.install-*'
            Write-Warning "Stale plugin staging folder(s) detected in ${GlobalPluginsDir}: $names. Clean up with: Remove-Item -Path `"$cleanGlob`" -Recurse -Force"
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
    $parsed = $raw | ConvertFrom-Json -NoEnumerate
    $items = @(
        if ($null -eq $parsed) {
            @()
        } elseif ($parsed -is [System.Collections.IEnumerable] -and $parsed -isnot [string] -and $null -eq $parsed.PSObject.Properties['plugins']) {
            @($parsed)
        } elseif ($null -ne $parsed.PSObject.Properties['plugins']) {
            if ($null -eq $parsed.plugins) { @() } else { @($parsed.plugins) }
        } else {
            @($parsed)
        }
    )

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

function Format-CmdArgument {
    param([string]$Value)
    if ($null -eq $Value) {
        return '""'
    }
    if ($Value -match "[\r\n\0]") {
        throw 'Refusing to invoke Windows batch command with CR/LF/NUL control characters in argument.'
    }
    $escaped = [regex]::Replace($Value, '(\\*)(?=["%]|$)', '$1$1')
    $escaped = $escaped.Replace('"', '""')
    $escaped = $escaped.Replace('%', '"^%"')
    return "`"$escaped`""
}

function Invoke-NativeCommandSeparated {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Arguments,
        [string]$WorkingDirectory = ''
    )
    if ($FilePath -match "[\r\n\0]") {
        throw 'Refusing to invoke command with CR/LF/NUL control characters in FilePath.'
    }
    if ($WorkingDirectory -match "[\r\n\0]") {
        throw 'Refusing to invoke command with CR/LF/NUL control characters in WorkingDirectory.'
    }
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        $resolvedWorkingDir = $WorkingDirectory
        if ($IsWindows -and $resolvedWorkingDir -match '^\\\\\?\\([A-Za-z]:(?:\\.*)?)$') {
            $resolvedWorkingDir = $Matches[1]
        }
        $psi.WorkingDirectory = $resolvedWorkingDir
    }

    $ext = [System.IO.Path]::GetExtension($FilePath)
    if ($ext -ieq '.ps1') {
        $pwshPath = $null
        try {
            $procPath = (Get-Process -Id $PID -ErrorAction SilentlyContinue).Path
            if (-not [string]::IsNullOrWhiteSpace($procPath) -and (Split-Path -Path $procPath -Leaf) -like 'pwsh*') {
                $pwshPath = $procPath
            }
        } catch {
            $pwshPath = $null
        }
        if ([string]::IsNullOrWhiteSpace($pwshPath)) {
            $pwshCmd = Get-Command 'pwsh' -ErrorAction SilentlyContinue
            if ($null -ne $pwshCmd -and $pwshCmd.Source) {
                $pwshPath = $pwshCmd.Source
            } else {
                throw 'Could not locate pwsh executable to run .ps1 command.'
            }
        }
        $psi.FileName = $pwshPath
        [void]$psi.ArgumentList.Add('-NoProfile')
        if ($IsWindows) {
            $procPolicy = [string](Get-ExecutionPolicy -Scope Process)
            if ($procPolicy -eq 'Bypass' -or $procPolicy -eq 'Unrestricted') {
                [void]$psi.ArgumentList.Add('-ExecutionPolicy')
                [void]$psi.ArgumentList.Add($procPolicy)
            }
        }
        [void]$psi.ArgumentList.Add('-File')
        [void]$psi.ArgumentList.Add($FilePath)
        foreach ($arg in $Arguments) {
            [void]$psi.ArgumentList.Add($arg)
        }
    } elseif ($IsWindows -and ($ext -ieq '.cmd' -or $ext -ieq '.bat')) {
        if ($FilePath.Contains('"')) {
            throw 'Refusing to invoke Windows batch command with embedded double quote in FilePath.'
        }
        $comSpec = if (-not [string]::IsNullOrWhiteSpace($env:ComSpec)) {
            $env:ComSpec
        } elseif (-not [string]::IsNullOrWhiteSpace($env:SystemRoot)) {
            Join-Path $env:SystemRoot 'System32' 'cmd.exe'
        } else {
            'cmd.exe'
        }
        $cmdParts = [System.Collections.Generic.List[string]]::new()
        $cmdParts.Add('"' + $FilePath.Replace('%', '"^%"') + '"')
        foreach ($arg in $Arguments) {
            $cmdParts.Add((Format-CmdArgument -Value $arg))
        }
        $innerCmd = $cmdParts -join ' '
        $psi.FileName = $comSpec
        $psi.Arguments = "/d /v:off /s /c `"$innerCmd`""
    } else {
        $psi.FileName = $FilePath
        foreach ($arg in $Arguments) {
            [void]$psi.ArgumentList.Add($arg)
        }
    }

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    try {
        [void]$proc.Start()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()
        $stdout = $outTask.GetAwaiter().GetResult()
        $stderr = $errTask.GetAwaiter().GetResult()
        return @{
            ExitCode = $proc.ExitCode
            StdOut   = if ($null -ne $stdout) { $stdout.Trim() } else { '' }
            StdErr   = if ($null -ne $stderr) { $stderr.Trim() } else { '' }
        }
    } finally {
        $proc.Dispose()
    }
}

function Get-InstalledClaudePluginStatus {
    param([string]$ClaudeExe)
    $res = Invoke-NativeCommandSeparated -FilePath $ClaudeExe -Arguments @('plugin', 'list', '--json')
    if ($res.ExitCode -ne 0) {
        $detail = (@($res.StdErr, $res.StdOut) | Where-Object { $_ }) -join ' '
        throw "claude plugin list --json failed (exit $($res.ExitCode)): $detail"
    }
    if ([string]::IsNullOrWhiteSpace($res.StdOut)) {
        return @{ Installed = $false; TotalCount = 0; Entry = $null; Matches = @() }
    }
    $parsed = $res.StdOut | ConvertFrom-Json -NoEnumerate
    $items = @(
        if ($null -eq $parsed) {
            @()
        } elseif ($parsed -is [System.Collections.IEnumerable] -and $parsed -isnot [string] -and $null -eq $parsed.PSObject.Properties['plugins']) {
            @($parsed)
        } elseif ($null -ne $parsed.PSObject.Properties['plugins']) {
            if ($null -eq $parsed.plugins) { @() } else { @($parsed.plugins) }
        } else {
            @($parsed)
        }
    )

    $matchesList = [System.Collections.Generic.List[object]]::new()
    foreach ($item in $items) {
        if ($null -eq $item) { continue }
        $itemName = if ($null -ne $item.PSObject.Properties['name']) { [string]$item.name } else { '' }
        $itemId = if ($null -ne $item.PSObject.Properties['id']) { [string]$item.id } else { '' }
        if (
            $itemName -eq 'token-governor' -or
            $itemId -eq 'token-governor' -or
            $itemId -eq 'token-governor@token-governor' -or
            $itemName -eq 'token-governor@token-governor' -or
            $itemId.StartsWith('token-governor@', [System.StringComparison]::Ordinal)
        ) {
            $matchesList.Add($item)
        }
    }

    $match = if ($matchesList.Count -gt 0) { $matchesList[0] } else { $null }
    return @{
        Installed  = ($null -ne $match)
        TotalCount = $items.Count
        Entry      = $match
        Matches    = @($matchesList)
    }
}

function Get-NormalizedProjectPathKey {
    param([string]$ProjectPath)
    if ([string]::IsNullOrWhiteSpace($ProjectPath)) {
        return ''
    }
    $trimmed = $ProjectPath.Trim()
    if ($IsWindows -and $trimmed -match '^\\\\\?\\([A-Za-z]:(?:\\.*)?)$') {
        $trimmed = $Matches[1]
    }
    try {
        $full = [System.IO.Path]::GetFullPath($trimmed)
    } catch {
        $full = $trimmed
    }
    if ($IsWindows -and $full -match '^\\\\\?\\([A-Za-z]:(?:\\.*)?)$') {
        $full = $Matches[1]
    }
    $root = ''
    try {
        $root = [System.IO.Path]::GetPathRoot($full)
    } catch {
        $root = ''
    }
    if (-not [string]::IsNullOrEmpty($root) -and $full.Length -gt $root.Length) {
        $full = $full.TrimEnd('\', '/')
    }
    if ($IsWindows) {
        return $full.ToLowerInvariant()
    }
    return $full
}

function Get-SkippedClaudeEntryKey {
    param(
        [string]$Id,
        [string]$Scope,
        [string]$RawProjectPath
    )
    $normId = if ([string]::IsNullOrWhiteSpace($Id)) { 'token-governor@token-governor' } else { $Id.Trim() }
    $normScope = if ([string]::IsNullOrWhiteSpace($Scope)) { '' } else { $Scope.Trim().ToLowerInvariant() }
    $normRawPath = if ([string]::IsNullOrWhiteSpace($RawProjectPath)) { '' } else { $RawProjectPath.Trim() }
    if ($IsWindows) {
        $normRawPath = $normRawPath.ToLowerInvariant()
    }
    return "$normId|$normScope|$normRawPath"
}

function Get-ClaudePluginEntryDescriptors {
    param(
        [AllowEmptyCollection()][object[]]$Entries = @()
    )
    $result = [System.Collections.Generic.List[object]]::new()
    foreach ($entry in @($Entries)) {
        if ($null -eq $entry) { continue }
        $entryId = if ($null -ne $entry.PSObject.Properties['id'] -and -not [string]::IsNullOrWhiteSpace([string]$entry.id)) {
            ([string]$entry.id).Trim()
        } else {
            'token-governor@token-governor'
        }
        $entryScope = if ($null -ne $entry.PSObject.Properties['scope'] -and -not [string]::IsNullOrWhiteSpace([string]$entry.scope)) {
            ([string]$entry.scope).Trim().ToLowerInvariant()
        } else {
            ''
        }
        $rawProjectPath = ''
        if (
            $entryScope -in @('project', 'local') -and
            $null -ne $entry.PSObject.Properties['projectPath'] -and
            -not [string]::IsNullOrWhiteSpace([string]$entry.projectPath)
        ) {
            $rawProjectPath = ([string]$entry.projectPath).Trim()
        }
        $workingDir = ''
        $normProjectPath = ''
        $missingProjectPath = $false
        if (-not [string]::IsNullOrWhiteSpace($rawProjectPath)) {
            $hasControlChars = ($rawProjectPath -match "[\r\n\0]")
            if (-not $hasControlChars) {
                try {
                    $candidatePath = $rawProjectPath
                    if ($IsWindows -and $candidatePath -match '^\\\\\?\\([A-Za-z]:\\.*)$') {
                        $candidatePath = $Matches[1]
                    }
                    if (Test-Path -LiteralPath $candidatePath -PathType Container) {
                        $workingDir = (Get-Item -LiteralPath $candidatePath -Force).FullName
                        if ($IsWindows -and $workingDir -match '^\\\\\?\\([A-Za-z]:\\.*)$') {
                            $workingDir = $Matches[1]
                        }
                        $workingDir = [System.IO.Path]::GetFullPath($workingDir)
                        if ($IsWindows -and $workingDir -match '^\\\\\?\\([A-Za-z]:\\.*)$') {
                            $workingDir = $Matches[1]
                        }
                        $normProjectPath = Get-NormalizedProjectPathKey -ProjectPath $workingDir
                    }
                } catch {
                    $workingDir = ''
                    $normProjectPath = ''
                }
            }
            if ([string]::IsNullOrWhiteSpace($workingDir)) {
                $missingProjectPath = $true
                Write-Warning "Claude Code plugin '$entryId' (scope '$entryScope') references missing or invalid projectPath '$rawProjectPath'; skipping entry (will not fall back to current directory)."
            }
        }
        $result.Add(@{
            Id                    = $entryId
            Scope                 = $entryScope
            RawProjectPath        = $rawProjectPath
            ProjectPath           = $workingDir
            WorkingDirectory      = $workingDir
            NormalizedProjectPath = $normProjectPath
            MissingProjectPath    = $missingProjectPath
        })
    }
    return $result.ToArray()
}

function Invoke-ClaudePluginUninstall {
    param(
        [Parameter(Mandatory = $true)][string]$ClaudeExe
    )
    $cPre = Get-InstalledClaudePluginStatus -ClaudeExe $ClaudeExe
    $skippedEntryKeys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    $skippedCount = 0
    if ($cPre.Installed) {
        $entriesToRemove = if ($cPre.Matches -and $cPre.Matches.Count -gt 0) { @($cPre.Matches) } else { @($cPre.Entry) }
        $descriptors = @(Get-ClaudePluginEntryDescriptors -Entries $entriesToRemove)
        $seenUninstall = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
        foreach ($desc in $descriptors) {
            if ($desc.MissingProjectPath) {
                $skippedCount++
                [void]$skippedEntryKeys.Add((Get-SkippedClaudeEntryKey -Id $desc.Id -Scope $desc.Scope -RawProjectPath $desc.RawProjectPath))
                continue
            }
            $uninstallKey = "$($desc.Id)|$($desc.Scope)|$($desc.NormalizedProjectPath)"
            if (-not $seenUninstall.Add($uninstallKey)) {
                continue
            }
            $scopeLabel = if ($desc.Scope) { " (scope: $($desc.Scope))" } else { '' }
            Write-Host "[INFO] Uninstalling Claude Code plugin: $($desc.Id)$scopeLabel"
            $unArgs = @('plugin', 'uninstall', $desc.Id)
            if (-not [string]::IsNullOrWhiteSpace($desc.Scope)) {
                $unArgs += @('--scope', $desc.Scope)
            }
            $unRes = Invoke-NativeCommandSeparated -FilePath $ClaudeExe -Arguments $unArgs -WorkingDirectory $desc.WorkingDirectory
            if ($unRes.ExitCode -ne 0) {
                $unDetail = (@($unRes.StdErr, $unRes.StdOut) | Where-Object { $_ }) -join ' '
                throw "claude $($unArgs -join ' ') failed (exit $($unRes.ExitCode)): $unDetail"
            }
        }
    } else {
        Write-Host '[INFO] Claude Code plugin token-governor is already absent.'
    }
    $cPost = Get-InstalledClaudePluginStatus -ClaudeExe $ClaudeExe
    if ($cPost.Installed) {
        $postRawEntries = if ($cPost.Matches -and $cPost.Matches.Count -gt 0) { @($cPost.Matches) } else { @($cPost.Entry) }
        $remainingUnexpected = [System.Collections.Generic.List[object]]::new()
        foreach ($entry in $postRawEntries) {
            if ($null -eq $entry) { continue }
            $postId = if ($null -ne $entry.PSObject.Properties['id'] -and -not [string]::IsNullOrWhiteSpace([string]$entry.id)) {
                ([string]$entry.id).Trim()
            } else {
                'token-governor@token-governor'
            }
            $postScope = if ($null -ne $entry.PSObject.Properties['scope'] -and -not [string]::IsNullOrWhiteSpace([string]$entry.scope)) {
                ([string]$entry.scope).Trim().ToLowerInvariant()
            } else {
                ''
            }
            $postRawProjectPath = if (
                $postScope -in @('project', 'local') -and
                $null -ne $entry.PSObject.Properties['projectPath'] -and
                -not [string]::IsNullOrWhiteSpace([string]$entry.projectPath)
            ) {
                ([string]$entry.projectPath).Trim()
            } else {
                ''
            }
            if ($skippedEntryKeys.Count -gt 0) {
                $postSkipKey = Get-SkippedClaudeEntryKey -Id $postId -Scope $postScope -RawProjectPath $postRawProjectPath
                if ($skippedEntryKeys.Contains($postSkipKey)) {
                    continue
                }
            }
            $remainingUnexpected.Add($entry)
        }
        if ($remainingUnexpected.Count -gt 0) {
            throw 'token-governor still appears in claude plugin list --json after uninstall.'
        }
        Write-Warning "Skipped $skippedCount Claude Code plugin entry(ies) with missing or invalid projectPath; they remain in claude plugin list --json and were not uninstalled from current directory."
        return
    }
    Write-Host "[OK] token-governor uninstalled cleanly from Claude Code."
}

function Invoke-ClaudePluginInstall {
    param(
        [Parameter(Mandatory = $true)][string]$ClaudeExe,
        [Parameter(Mandatory = $true)][string]$MarketplaceRoot,
        [Parameter(Mandatory = $true)][string]$ExpectedVersion
    )
    $cPre = Get-InstalledClaudePluginStatus -ClaudeExe $ClaudeExe
    $reinstallTargets = [System.Collections.Generic.List[object]]::new()
    $skippedEntryKeys = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)

    if ($cPre.Installed) {
        $entriesToRefresh = if ($cPre.Matches -and $cPre.Matches.Count -gt 0) { @($cPre.Matches) } else { @($cPre.Entry) }
        $descriptors = @(Get-ClaudePluginEntryDescriptors -Entries $entriesToRefresh)
        $validDescriptors = [System.Collections.Generic.List[object]]::new()
        $skippedDescriptors = [System.Collections.Generic.List[object]]::new()

        foreach ($desc in $descriptors) {
            if ($desc.MissingProjectPath) {
                $skippedDescriptors.Add($desc)
                [void]$skippedEntryKeys.Add((Get-SkippedClaudeEntryKey -Id $desc.Id -Scope $desc.Scope -RawProjectPath $desc.RawProjectPath))
                continue
            }
            $validDescriptors.Add($desc)
        }

        if ($validDescriptors.Count -eq 0) {
            $missingSummary = ($skippedDescriptors | ForEach-Object { "'$($_.RawProjectPath)' (scope '$($_.Scope)')" }) -join ', '
            throw "Cannot refresh Claude Code plugin: all existing installation entries reference missing or invalid projectPath ($missingSummary). Refusing to fall back to current directory; remove stale entries or install from a valid project directory."
        }

        $seenTargets = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
        foreach ($desc in $validDescriptors) {
            $targetKey = "$($desc.Scope)|$($desc.NormalizedProjectPath)"
            if ($seenTargets.Add($targetKey)) {
                $reinstallTargets.Add(@{
                    Scope                 = $desc.Scope
                    ProjectPath           = $desc.ProjectPath
                    NormalizedProjectPath = $desc.NormalizedProjectPath
                })
            }
        }

        $seenUninstall = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
        foreach ($desc in $validDescriptors) {
            $uninstallKey = "$($desc.Id)|$($desc.Scope)|$($desc.NormalizedProjectPath)"
            if (-not $seenUninstall.Add($uninstallKey)) {
                continue
            }
            $scopeLabel = if ($desc.Scope) { ", scope: $($desc.Scope)" } else { '' }
            Write-Host "[INFO] Uninstalling existing Claude Code plugin ($($desc.Id)$scopeLabel) to refresh local plugin cache..."
            $unArgs = @('plugin', 'uninstall', $desc.Id)
            if (-not [string]::IsNullOrWhiteSpace($desc.Scope)) {
                $unArgs += @('--scope', $desc.Scope)
            }
            $unRes = Invoke-NativeCommandSeparated -FilePath $ClaudeExe -Arguments $unArgs -WorkingDirectory $desc.WorkingDirectory
            if ($unRes.ExitCode -ne 0) {
                $unDetail = (@($unRes.StdErr, $unRes.StdOut) | Where-Object { $_ }) -join ' '
                throw "claude $($unArgs -join ' ') failed before reinstall (exit $($unRes.ExitCode)): $unDetail"
            }
        }
    }

    if ($reinstallTargets.Count -eq 0) {
        $reinstallTargets.Add(@{
            Scope                 = ''
            ProjectPath           = ''
            NormalizedProjectPath = ''
        })
    }

    foreach ($target in $reinstallTargets) {
        $instArgs = @('plugin', 'install', 'token-governor', '--marketplace', $MarketplaceRoot)
        if (-not [string]::IsNullOrWhiteSpace($target.Scope)) {
            $instArgs += @('--scope', $target.Scope)
        }
        $scopeNote = if ($target.Scope) { " (scope: $($target.Scope))" } else { '' }
        Write-Host "[INFO] Installing Claude Code plugin (v$ExpectedVersion)$scopeNote from marketplace at $MarketplaceRoot"
        $cInstRes = Invoke-NativeCommandSeparated -FilePath $ClaudeExe -Arguments $instArgs -WorkingDirectory $target.ProjectPath
        if ($cInstRes.ExitCode -ne 0) {
            $cInstDetail = (@($cInstRes.StdErr, $cInstRes.StdOut) | Where-Object { $_ }) -join ' '
            throw "claude $($instArgs -join ' ') failed (exit $($cInstRes.ExitCode)): $cInstDetail"
        }
        if ($cInstRes.StdOut) {
            Write-Host $cInstRes.StdOut
        }
    }

    $cPost = Get-InstalledClaudePluginStatus -ClaudeExe $ClaudeExe
    if (-not $cPost.Installed) {
        throw 'Claude plugin install finished, but token-governor was not found in claude plugin list --json.'
    }
    $postRawEntries = if ($cPost.Matches -and $cPost.Matches.Count -gt 0) { @($cPost.Matches) } else { @($cPost.Entry) }
    $postEntries = [System.Collections.Generic.List[object]]::new()
    foreach ($entry in $postRawEntries) {
        if ($null -eq $entry) { continue }
        $postId = if ($null -ne $entry.PSObject.Properties['id'] -and -not [string]::IsNullOrWhiteSpace([string]$entry.id)) {
            ([string]$entry.id).Trim()
        } else {
            'token-governor@token-governor'
        }
        $postScope = if ($null -ne $entry.PSObject.Properties['scope'] -and -not [string]::IsNullOrWhiteSpace([string]$entry.scope)) {
            ([string]$entry.scope).Trim().ToLowerInvariant()
        } else {
            ''
        }
        $postRawProjectPath = ''
        $postProjectPath = ''
        if (
            $postScope -in @('project', 'local') -and
            $null -ne $entry.PSObject.Properties['projectPath'] -and
            -not [string]::IsNullOrWhiteSpace([string]$entry.projectPath)
        ) {
            $postRawProjectPath = ([string]$entry.projectPath).Trim()
            $postProjectPath = Get-NormalizedProjectPathKey -ProjectPath $postRawProjectPath
        }
        if ($skippedEntryKeys.Count -gt 0) {
            $postSkipKey = Get-SkippedClaudeEntryKey -Id $postId -Scope $postScope -RawProjectPath $postRawProjectPath
            if ($skippedEntryKeys.Contains($postSkipKey)) {
                continue
            }
        }
        $postVersion = if ($null -ne $entry.PSObject.Properties['version'] -and $null -ne $entry.version) {
            [string]$entry.version
        } else {
            ''
        }
        $postEntries.Add(@{
            Scope                 = $postScope
            NormalizedProjectPath = $postProjectPath
            Version               = $postVersion
        })
    }

    if ($postEntries.Count -eq 0) {
        throw 'Claude plugin install finished, but token-governor was not found in claude plugin list --json.'
    }

    foreach ($pe in $postEntries) {
        if ($pe.Version -cne $ExpectedVersion) {
            $scopeText = if ($pe.Scope) { " for scope '$($pe.Scope)'" } else { '' }
            throw "Installed Claude plugin version mismatch$scopeText in claude plugin list --json (expected '$ExpectedVersion', got '$($pe.Version)')."
        }
    }

    $expectedScopeCounts = [ordered]@{}
    foreach ($target in $reinstallTargets) {
        if (-not [string]::IsNullOrWhiteSpace($target.Scope)) {
            if (-not $expectedScopeCounts.Contains($target.Scope)) {
                $expectedScopeCounts[$target.Scope] = 0
            }
            $expectedScopeCounts[$target.Scope]++
        }
    }

    foreach ($expectedScope in $expectedScopeCounts.Keys) {
        $scopeMatches = @($postEntries | Where-Object { $_.Scope -ceq $expectedScope })
        if ($scopeMatches.Count -eq 0) {
            throw "Claude plugin install finished, but expected scope '$expectedScope' was not found in claude plugin list --json."
        }
        if ($scopeMatches.Count -lt $expectedScopeCounts[$expectedScope]) {
            throw "Claude plugin install finished, but expected $($expectedScopeCounts[$expectedScope]) entries for scope '$expectedScope' and found $($scopeMatches.Count) in claude plugin list --json."
        }
    }

    foreach ($target in $reinstallTargets) {
        if ([string]::IsNullOrWhiteSpace($target.Scope)) {
            continue
        }
        if (-not [string]::IsNullOrWhiteSpace($target.NormalizedProjectPath)) {
            $scopeMatches = @($postEntries | Where-Object { $_.Scope -ceq $target.Scope })
            $anyPostHasPath = @($scopeMatches | Where-Object { -not [string]::IsNullOrWhiteSpace($_.NormalizedProjectPath) }).Count -gt 0
            if ($anyPostHasPath) {
                $pathMatches = @($scopeMatches | Where-Object { $_.NormalizedProjectPath -ceq $target.NormalizedProjectPath })
                if ($pathMatches.Count -eq 0) {
                    throw "Claude plugin install finished, but expected scope '$($target.Scope)' for projectPath '$($target.ProjectPath)' was not found in claude plugin list --json."
                }
            }
        }
    }

    $verifiedScopes = ($reinstallTargets | ForEach-Object { if ($_.Scope) { $_.Scope } else { 'user' } }) -join ', '
    Write-Host "[OK] token-governor v$ExpectedVersion installed and verified in claude plugin list --json (scopes: $verifiedScopes)."
}

function Invoke-ClaudeValidation {
    param([string]$ClaudeExe)
    foreach ($target in @(
        @{ Label = 'marketplace'; Path = $RepoRoot },
        @{ Label = 'plugin'; Path = $ClaudePluginDir }
    )) {
        Write-Host "[INFO] Running strict Claude validation ($($target.Label)): claude plugin validate `"$($target.Path)`" --strict --json"
        $cRes = Invoke-NativeCommandSeparated -FilePath $ClaudeExe -Arguments @('plugin', 'validate', $target.Path, '--strict', '--json')
        if ($cRes.ExitCode -ne 0) {
            $cDetail = (@($cRes.StdErr, $cRes.StdOut) | Where-Object { $_ }) -join ' '
            throw "claude plugin validate --strict --json failed on $($target.Path) (exit $($cRes.ExitCode)): $cDetail"
        }
        $cRaw = $cRes.StdOut
        $cObj = $cRaw | ConvertFrom-Json
        if ($null -ne $cObj.PSObject.Properties['success'] -and $cObj.success -eq $false) {
            throw "claude plugin validate reported success=false on $($target.Path): $cRaw"
        }
        $cErrs = if ($null -ne $cObj.PSObject.Properties['manifest'] -and $null -ne $cObj.manifest -and $null -ne $cObj.manifest.PSObject.Properties['errors']) {
            @($cObj.manifest.errors)
        } else {
            @()
        }
        if ($cErrs.Count -ne 0) {
            throw "claude plugin validate reported $($cErrs.Count) error(s) on $($target.Path): $cRaw"
        }
        if ($target.Label -eq 'plugin' -and $null -ne $cObj.PSObject.Properties['provides'] -and $null -ne $cObj.provides) {
            $cHooks = @($cObj.provides.hooks).Count
            $cAgents = @($cObj.provides.agents).Count
            if ($cHooks -ne 6 -or $cAgents -ne 2) {
                throw "Unexpected Claude plugin component counts (expected hooks=6, agents=2; got hooks=$cHooks, agents=$cAgents)."
            }
            Write-Host "[OK] claude plugin validate --strict --json passed ($($target.Label), errors=0, hooks=$cHooks, agents=$cAgents)."
        } else {
            Write-Host "[OK] claude plugin validate --strict --json passed ($($target.Label), errors=0)."
        }
    }
}

function Invoke-Checks {
    param([string]$AgyExe, [string]$ClaudeExe, [hashtable]$NodeInfo, [switch]$SkipAgy)
    $agyLabel = if ($AgyExe) { $AgyExe } elseif ($SkipAgy) { 'skipped (-SkipAgy)' } else { 'not found (skipped)' }
    $claudeLabel = if ($ClaudeExe) { $ClaudeExe } else { 'not found (skipped)' }
    Write-Host "[INFO] Runtime: Node.js v$($NodeInfo.Version), agy CLI: $agyLabel, claude CLI: $claudeLabel"

    Test-PureAsciiAndCrlf
    Test-EnvironmentHardening

    $testSuites = [System.Collections.Generic.List[string]]::new()
    foreach ($requiredSuite in @($TestFile, $DashboardTestFile)) {
        if (-not (Test-Path -LiteralPath $requiredSuite -PathType Leaf)) {
            throw "Test suite missing at $requiredSuite"
        }
        $testSuites.Add($requiredSuite)
    }
    if (Test-Path -LiteralPath $ClaudeTestFile -PathType Leaf) {
        $testSuites.Insert(1, $ClaudeTestFile)
    }
    $testsDir = Join-Path $RepoRoot 'tests'
    if (Test-Path -LiteralPath $testsDir -PathType Container) {
        $seenSuites = [System.Collections.Generic.HashSet[string]]::new(
            $(if ($IsWindows) { [System.StringComparer]::OrdinalIgnoreCase } else { [System.StringComparer]::Ordinal })
        )
        foreach ($s in $testSuites) {
            [void]$seenSuites.Add([System.IO.Path]::GetFullPath($s))
        }
        foreach ($extra in @(Get-ChildItem -LiteralPath $testsDir -File -Filter '*.test.js' | Sort-Object Name)) {
            $full = [System.IO.Path]::GetFullPath($extra.FullName)
            if ($seenSuites.Add($full)) {
                $testSuites.Add($extra.FullName)
            }
        }
    }
    Write-Host "[INFO] Running automated test suites: node --test $($testSuites -join ' ')"
    & $NodeInfo.Path --test @testSuites
    if ($LASTEXITCODE -ne 0) {
        throw "node --test failed with exit code $LASTEXITCODE."
    }
    Write-Host "[OK] node --test passed ($($testSuites.Count) test suites)."

    if ($AgyExe) {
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

    if ($ClaudeExe) {
        Invoke-ClaudeValidation -ClaudeExe $ClaudeExe
    }
}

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

function Remove-OwnedInstallStagingDir {
    param(
        [string]$PluginsRoot,
        [string]$InstallOutput
    )
    if ([string]::IsNullOrWhiteSpace($InstallOutput) -or -not (Test-Path -LiteralPath $PluginsRoot -PathType Container)) {
        return
    }
    Assert-NonReparseDirectory -LiteralDir $PluginsRoot
    $rootFull = [System.IO.Path]::GetFullPath($PluginsRoot).TrimEnd('\', '/')

    $ownedNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $rxMatches = [regex]::Matches($InstallOutput, '(?:^|[\\/''"\s])(\.install-[A-Za-z0-9._-]+)(?:[\\/''"\s:]|$)')
    foreach ($m in $rxMatches) {
        $name = $m.Groups[1].Value
        if ($name -match '^\.install-[A-Za-z0-9._-]+$' -and $name -notmatch '\.\.') {
            [void]$ownedNames.Add($name)
        }
    }

    foreach ($stageName in $ownedNames) {
        $candidateDir = [System.IO.Path]::GetFullPath((Join-Path $rootFull $stageName))
        $parentFull = (Split-Path -Path $candidateDir -Parent).TrimEnd('\', '/')
        $leafName = Split-Path -Path $candidateDir -Leaf
        if ($parentFull -ine $rootFull -or $leafName -cne $stageName) {
            continue
        }
        if (-not (Test-Path -LiteralPath $candidateDir -PathType Container)) {
            continue
        }
        Assert-NonReparseDirectory -LiteralDir $candidateDir
        $nestedEntries = @(Get-ChildItem -LiteralPath $candidateDir -Recurse -Force -ErrorAction Stop)
        foreach ($nested in $nestedEntries) {
            if (($nested.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing to remove staging folder containing nested reparse point: $($nested.FullName)"
            }
        }
        $foreignManifest = $false
        foreach ($manifestFile in @($nestedEntries | Where-Object { -not $_.PSIsContainer -and $_.Name -ieq 'plugin.json' })) {
            try {
                $mObj = Get-Content -LiteralPath $manifestFile.FullName -Raw | ConvertFrom-Json
                if ($null -ne $mObj -and $null -ne $mObj.PSObject.Properties['name'] -and [string]$mObj.name -cne 'token-governor') {
                    $foreignManifest = $true
                    break
                }
            } catch {
                $foreignManifest = $true
                break
            }
        }
        if ($foreignManifest) {
            continue
        }
        Remove-Item -LiteralPath $candidateDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function ConvertTo-NormalizedRelKey {
    param([string]$FullPath, [int]$RootPrefixLength)
    return $FullPath.Substring($RootPrefixLength).Replace('\', '/')
}

function Join-RelativeSubPath {
    param([string]$BaseDir, [string]$RelKey)
    $result = $BaseDir
    foreach ($part in ($RelKey -split '/')) {
        if ($part) {
            $result = Join-Path $result $part
        }
    }
    return $result
}

function Sync-InstalledPluginInPlace {
    param(
        [string]$SourceDir,
        [string]$PluginsRoot,
        [string]$ReportedTargetDir,
        [ref]$BundleConsistent,
        [string]$BackupRoot = ([System.IO.Path]::GetTempPath())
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
    $strCmp = if ($IsWindows) { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
    if ($leaf -cne 'token-governor' -or [string]::IsNullOrWhiteSpace($resolvedCandidate) -or -not [string]::Equals($resolvedCandidate, $expectedTarget, $strCmp)) {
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

    $keyComparer = if ($IsWindows) { [System.StringComparer]::OrdinalIgnoreCase } else { [System.StringComparer]::Ordinal }
    $srcPrefixLen = ([System.IO.Path]::GetFullPath($SourceDir).TrimEnd('\', '/')).Length + 1
    $dstPrefixLen = ($expectedTarget.TrimEnd('\', '/')).Length + 1

    $origRelDirs = [System.Collections.Generic.HashSet[string]]::new($keyComparer)
    $origRelFiles = [System.Collections.Generic.HashSet[string]]::new($keyComparer)
    $backupDir = Join-Path $BackupRoot ("tg-sync-backup-$PID-" + [guid]::NewGuid().ToString('N'))
    $deleteBackup = $true
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

    try {
        foreach ($origDir in @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -Directory)) {
            $relKey = ConvertTo-NormalizedRelKey -FullPath $origDir.FullName -RootPrefixLength $dstPrefixLen
            [void]$origRelDirs.Add($relKey)
            New-Item -ItemType Directory -Path (Join-RelativeSubPath -BaseDir $backupDir -RelKey $relKey) -Force | Out-Null
        }
        foreach ($origFile in @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -File)) {
            $relKey = ConvertTo-NormalizedRelKey -FullPath $origFile.FullName -RootPrefixLength $dstPrefixLen
            [void]$origRelFiles.Add($relKey)
            $bakFile = Join-RelativeSubPath -BaseDir $backupDir -RelKey $relKey
            $bakParent = Split-Path -Path $bakFile -Parent
            if (-not (Test-Path -LiteralPath $bakParent)) {
                New-Item -ItemType Directory -Path $bakParent -Force | Out-Null
            }
            [System.IO.File]::Copy($origFile.FullName, $bakFile, $true)
        }

        $expectedRelFiles = [System.Collections.Generic.HashSet[string]]::new($keyComparer)
        $expectedRelDirs = [System.Collections.Generic.HashSet[string]]::new($keyComparer)
        $stagedPairs = [System.Collections.Generic.List[hashtable]]::new()
        $tmpSuffix = ".tg-sync-$PID.tmp"

        $deleteBackup = $false
        if ($null -ne $BundleConsistent) {
            $BundleConsistent.Value = $false
        }

        try {
            foreach ($srcDir in @(Get-ChildItem -LiteralPath $SourceDir -Recurse -Force -Directory)) {
                $relDir = ConvertTo-NormalizedRelKey -FullPath $srcDir.FullName -RootPrefixLength $srcPrefixLen
                [void]$expectedRelDirs.Add($relDir)
                $dstSubDir = Join-RelativeSubPath -BaseDir $expectedTarget -RelKey $relDir
                if (-not (Test-Path -LiteralPath $dstSubDir)) {
                    New-Item -ItemType Directory -Path $dstSubDir -Force | Out-Null
                }
                Assert-NonReparseDirectory -LiteralDir $dstSubDir
            }

            foreach ($srcFile in @(Get-ChildItem -LiteralPath $SourceDir -Recurse -Force -File)) {
                $relFile = ConvertTo-NormalizedRelKey -FullPath $srcFile.FullName -RootPrefixLength $srcPrefixLen
                [void]$expectedRelFiles.Add($relFile)
                $dstFile = Join-RelativeSubPath -BaseDir $expectedTarget -RelKey $relFile
                $dstParent = Split-Path -Path $dstFile -Parent
                if (-not (Test-Path -LiteralPath $dstParent)) {
                    New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
                }
                Assert-NonReparseDirectory -LiteralDir $dstParent
                $tmpFile = "$dstFile$tmpSuffix"
                [System.IO.File]::Copy($srcFile.FullName, $tmpFile, $true)
                $stagedPairs.Add(@{ Tmp = $tmpFile; Dst = $dstFile })
            }

            foreach ($pair in $stagedPairs) {
                [System.IO.File]::Move($pair.Tmp, $pair.Dst, $true)
            }

            foreach ($dstFile in @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -File)) {
                $relDst = ConvertTo-NormalizedRelKey -FullPath $dstFile.FullName -RootPrefixLength $dstPrefixLen
                if (-not $expectedRelFiles.Contains($relDst)) {
                    Remove-Item -LiteralPath $dstFile.FullName -Force -ErrorAction Stop
                }
            }

            $dstDirsDesc = @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -Directory | Sort-Object { $_.FullName.Length } -Descending)
            foreach ($dstDir in $dstDirsDesc) {
                $relDstDir = ConvertTo-NormalizedRelKey -FullPath $dstDir.FullName -RootPrefixLength $dstPrefixLen
                if (-not $expectedRelDirs.Contains($relDstDir)) {
                    Assert-NonReparseDirectory -LiteralDir $dstDir.FullName
                    Remove-Item -LiteralPath $dstDir.FullName -Recurse -Force -ErrorAction Stop
                }
            }

            $deleteBackup = $true
            if ($null -ne $BundleConsistent) {
                $BundleConsistent.Value = $true
            }
        } catch {
            $syncErr = $_
            try {
                foreach ($pair in $stagedPairs) {
                    if (Test-Path -LiteralPath $pair.Tmp) {
                        Remove-Item -LiteralPath $pair.Tmp -Force -ErrorAction SilentlyContinue
                    }
                }
                foreach ($curFile in @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -File)) {
                    $relCur = ConvertTo-NormalizedRelKey -FullPath $curFile.FullName -RootPrefixLength $dstPrefixLen
                    if ($curFile.Name.EndsWith($tmpSuffix, [System.StringComparison]::OrdinalIgnoreCase) -or -not $origRelFiles.Contains($relCur)) {
                        Remove-Item -LiteralPath $curFile.FullName -Force -ErrorAction Stop
                    }
                }
                foreach ($relOrigDir in @($origRelDirs | Sort-Object { $_.Length })) {
                    $restoreDir = Join-RelativeSubPath -BaseDir $expectedTarget -RelKey $relOrigDir
                    if (-not (Test-Path -LiteralPath $restoreDir)) {
                        New-Item -ItemType Directory -Path $restoreDir -Force -ErrorAction Stop | Out-Null
                    }
                    Assert-NonReparseDirectory -LiteralDir $restoreDir
                }
                foreach ($relOrigFile in $origRelFiles) {
                    $bakFile = Join-RelativeSubPath -BaseDir $backupDir -RelKey $relOrigFile
                    $restoreFile = Join-RelativeSubPath -BaseDir $expectedTarget -RelKey $relOrigFile
                    $restoreParent = Split-Path -Path $restoreFile -Parent
                    if (-not (Test-Path -LiteralPath $restoreParent)) {
                        New-Item -ItemType Directory -Path $restoreParent -Force -ErrorAction Stop | Out-Null
                    }
                    Assert-NonReparseDirectory -LiteralDir $restoreParent
                    [System.IO.File]::Copy($bakFile, $restoreFile, $true)
                }
                $extraDirsDesc = @(Get-ChildItem -LiteralPath $expectedTarget -Recurse -Force -Directory | Sort-Object { $_.FullName.Length } -Descending)
                foreach ($extraDir in $extraDirsDesc) {
                    $relExtraDir = ConvertTo-NormalizedRelKey -FullPath $extraDir.FullName -RootPrefixLength $dstPrefixLen
                    if (-not $origRelDirs.Contains($relExtraDir)) {
                        Assert-NonReparseDirectory -LiteralDir $extraDir.FullName
                        Remove-Item -LiteralPath $extraDir.FullName -Recurse -Force -ErrorAction Stop
                    }
                }
                $deleteBackup = $true
                if ($null -ne $BundleConsistent) {
                    $BundleConsistent.Value = $true
                }
            } catch {
                $rbErr = $_
                throw "In-place plugin sync failed ($($syncErr.Exception.Message)) and rollback also failed ($($rbErr.Exception.Message)). Previous bundle backup preserved at '$backupDir'."
            }
            throw $syncErr
        }
    } finally {
        if ($deleteBackup -and (Test-Path -LiteralPath $backupDir)) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

if ($MyInvocation.InvocationName -eq '.') {
    return
}

$nodeInfo = Resolve-NodePath
$agyExe = if ($SkipAgy) {
    $null
} else {
    $agyOptional = (-not $Install -and -not $Uninstall -and ($InstallClaude -or $UninstallClaude))
    Resolve-AgyPath -Optional:$agyOptional
}
$claudeExe = Resolve-ClaudePath -Required:($InstallClaude -or $UninstallClaude)

if ($Uninstall -or $UninstallClaude) {
    if ($Uninstall) {
        Write-Host "[INFO] Uninstalling global Antigravity plugin: token-governor"
        & $agyExe plugin uninstall token-governor
        if ($LASTEXITCODE -ne 0) {
            throw "agy plugin uninstall token-governor failed with exit code $LASTEXITCODE."
        }
        $post = Get-InstalledPluginStatus -AgyExe $agyExe
        if ($post.Installed) {
            throw 'token-governor still appears in agy plugin list --json after uninstall.'
        }
        Write-Host "[OK] token-governor uninstalled cleanly from Antigravity."
    }
    if ($UninstallClaude) {
        Invoke-ClaudePluginUninstall -ClaudeExe $claudeExe
    }
    exit 0
}

Invoke-Checks -AgyExe $agyExe -ClaudeExe $claudeExe -NodeInfo $nodeInfo -SkipAgy:$SkipAgy

if ($Install) {
    $manifestObj = Get-Content -LiteralPath (Join-Path $PluginDir 'plugin.json') -Raw | ConvertFrom-Json
    $expectedVersion = [string]$manifestObj.version
    $preStatus = Get-InstalledPluginStatus -AgyExe $agyExe
    $wasEnabled = $false
    if ($preStatus.Installed -and $null -ne $preStatus.Entry -and $null -ne $preStatus.Entry.PSObject.Properties['enabled']) {
        $wasEnabled = [bool]$preStatus.Entry.enabled
    }

    $instOut = ''
    $instExit = 0
    $bundleConsistent = $true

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
            Sync-InstalledPluginInPlace -SourceDir $PluginDir -PluginsRoot $GlobalPluginsDir -ReportedTargetDir $entryPath -BundleConsistent ([ref]$bundleConsistent)
            Remove-OwnedInstallStagingDir -PluginsRoot $GlobalPluginsDir -InstallOutput $instOut
            Write-Host '[OK] In-place validated plugin file sync completed and owned .install-* staging folder cleaned.'
        } else {
            $cleanGlob = Join-Path $GlobalPluginsDir '.install-*'
            Write-Warning "If Windows encountered a transient folder-rename lock, run: Remove-Item -Path `"$cleanGlob`" -Recurse -Force"
            throw "agy plugin install failed (exit $instExit): $instOut"
        }
    } finally {
        if ($instExit -ne 0 -and $instOut) {
            try {
                Remove-OwnedInstallStagingDir -PluginsRoot $GlobalPluginsDir -InstallOutput $instOut
            } catch {
                Write-Warning "Failed to clean up owned .install-* staging folder: $($_.Exception.Message)"
            }
        }
        if ($wasEnabled) {
            if ($bundleConsistent) {
                $enOut = (& $agyExe plugin enable token-governor 2>&1 | Out-String).Trim()
                if ($LASTEXITCODE -ne 0) {
                    throw "agy plugin enable token-governor failed in finally block (exit $LASTEXITCODE): $enOut"
                }
                Write-Host '[OK] token-governor re-enabled.'
            } else {
                Write-Warning 'Skipping automatic re-enable of token-governor because both in-place sync and rollback failed; repair the installation before re-enabling.'
            }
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

if ($InstallClaude) {
    $cManifest = Get-Content -LiteralPath (Join-Path $ClaudePluginDir '.claude-plugin' 'plugin.json') -Raw | ConvertFrom-Json
    $cExpectedVer = [string]$cManifest.version
    Invoke-ClaudePluginInstall -ClaudeExe $claudeExe -MarketplaceRoot $RepoRoot -ExpectedVersion $cExpectedVer
}
