#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateRange(0, 65535)]
    [int]$Port = 47821,
    [switch]$NoOpen,
    [switch]$Once,
    [switch]$Check,
    [switch]$SnapshotQuota,
    [Nullable[double]]$Claude7d,
    [Nullable[double]]$Claude7dFable,
    [Nullable[double]]$Claude5h,
    [string[]]$ClaudeBucket,
    [string]$ClaudeResetAt,
    [string]$Claude5hResetAt
)

$ErrorActionPreference = 'Stop'

$RepoRoot = $PSScriptRoot
$DashboardDir = Join-Path $RepoRoot 'dashboard'
$PublicDir = Join-Path $DashboardDir 'public'
$ServerScript = Join-Path $DashboardDir 'server.js'
$SelfPath = Join-Path $RepoRoot 'dashboard.ps1'

function Get-NormalizedRelPath {
    param(
        [Parameter(Mandatory)]
        [string]$FullPath
    )
    $root = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/')
    $full = [System.IO.Path]::GetFullPath($FullPath)
    if ($full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $full.Substring($root.Length).TrimStart('\', '/').Replace('\', '/')
    }
    return $full.Replace('\', '/')
}

function Resolve-NodePath {
    $cmd = Get-Command 'node' -ErrorAction SilentlyContinue
    if ($null -eq $cmd -or [string]::IsNullOrWhiteSpace($cmd.Source)) {
        throw 'Node.js (node) was not found on PATH. Install Node.js 22+ and retry.'
    }
    return $cmd.Source
}

function Test-PureAsciiBytes {
    param(
        [Parameter(Mandatory)]
        [byte[]]$Bytes
    )
    for ($i = 0; $i -lt $Bytes.Length; $i++) {
        $b = $Bytes[$i]
        if ($b -eq 0 -or $b -gt 0x7F) {
            return $i
        }
    }
    return -1
}

function Test-StrictCrlfBytes {
    param(
        [Parameter(Mandatory)]
        [byte[]]$Bytes
    )
    $crlfCount = 0
    for ($i = 0; $i -lt $Bytes.Length; $i++) {
        $b = $Bytes[$i]
        if ($b -eq 0x0A) {
            if ($i -eq 0 -or $Bytes[$i - 1] -ne 0x0D) {
                return @{ Ok = $false; Reason = "bare LF at byte $i" }
            }
            $crlfCount++
        } elseif ($b -eq 0x0D) {
            if (($i + 1) -ge $Bytes.Length -or $Bytes[$i + 1] -ne 0x0A) {
                return @{ Ok = $false; Reason = "bare CR at byte $i" }
            }
        }
    }
    if ($crlfCount -eq 0) {
        return @{ Ok = $false; Reason = 'no CRLF line endings found' }
    }
    return @{ Ok = $true; Reason = '' }
}

function Invoke-DashboardCheck {
    $failures = [System.Collections.Generic.List[string]]::new()
    $nodeExe = Resolve-NodePath

    $bs = [string][char]92
    $fs = '/'
    $bannedPaths = @(
        ('C:' + $bs + 'Users' + $bs),
        ('E:' + $bs + 'Code'),
        ('C:' + $fs + 'Users' + $fs),
        ('E:' + $fs + 'Code')
    )

    if (-not (Test-Path -LiteralPath $SelfPath -PathType Leaf)) {
        $failures.Add('Missing dashboard.ps1 at repository root.')
    } else {
        $selfBytes = [System.IO.File]::ReadAllBytes($SelfPath)
        $badIdx = Test-PureAsciiBytes -Bytes $selfBytes
        if ($badIdx -ge 0) {
            $failures.Add("dashboard.ps1 contains non-ASCII or NUL byte at offset $badIdx.")
        }
        $crlf = Test-StrictCrlfBytes -Bytes $selfBytes
        if (-not $crlf.Ok) {
            $failures.Add("dashboard.ps1 failed strict CRLF check: $($crlf.Reason).")
        }
        $selfText = [System.Text.Encoding]::ASCII.GetString($selfBytes)
        foreach ($bp in $bannedPaths) {
            if ($selfText.IndexOf($bp, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $failures.Add("dashboard.ps1 contains banned literal path pattern.")
            }
        }
    }

    if (-not (Test-Path -LiteralPath $DashboardDir -PathType Container)) {
        $failures.Add('Missing dashboard/ directory.')
    } else {
        $dashFiles = @(Get-ChildItem -LiteralPath $DashboardDir -Recurse -File -ErrorAction Stop | Sort-Object FullName)
        if ($dashFiles.Count -eq 0) {
            $failures.Add('No files found under dashboard/.')
        }

        $jsCount = 0
        foreach ($file in $dashFiles) {
            $rel = Get-NormalizedRelPath -FullPath $file.FullName
            $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
            $badIdx = Test-PureAsciiBytes -Bytes $bytes
            if ($badIdx -ge 0) {
                $failures.Add("${rel}: non-ASCII or NUL byte at offset $badIdx.")
                continue
            }
            $text = [System.Text.Encoding]::ASCII.GetString($bytes)
            foreach ($bp in $bannedPaths) {
                if ($text.IndexOf($bp, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $failures.Add("${rel}: contains banned literal path pattern.")
                }
            }
            if ($file.Extension.Equals('.js', [System.StringComparison]::OrdinalIgnoreCase)) {
                $jsCount++
                $out = & $nodeExe '--check' $file.FullName 2>&1
                if ($LASTEXITCODE -ne 0) {
                    $msg = if ($null -ne $out) { ($out | Out-String).Trim() } else { 'syntax check failed' }
                    $failures.Add("${rel}: node --check failed: $msg")
                }
            }
        }

        $publicFiles = @()
        if (Test-Path -LiteralPath $PublicDir -PathType Container) {
            $publicFiles = @(Get-ChildItem -LiteralPath $PublicDir -Recurse -File -ErrorAction Stop | Sort-Object FullName)
        }

        $allowedPublicExts = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($ext in @('.html', '.css', '.js', '.svg', '.json', '.txt', '.md')) {
            [void]$allowedPublicExts.Add($ext)
        }

        foreach ($file in $publicFiles) {
            $rel = Get-NormalizedRelPath -FullPath $file.FullName
            if (-not $allowedPublicExts.Contains($file.Extension)) {
                $failures.Add("${rel}: disallowed binary or non-text asset extension '$($file.Extension)'.")
                continue
            }
            $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
            $badIdx = Test-PureAsciiBytes -Bytes $bytes
            if ($badIdx -ge 0) {
                $failures.Add("${rel}: binary/non-ASCII byte at offset $badIdx.")
                continue
            }
            $text = [System.Text.Encoding]::ASCII.GetString($bytes)

            if ([System.Text.RegularExpressions.Regex]::IsMatch($text, '(?i)https?://')) {
                $failures.Add("${rel}: contains external http:// or https:// URL.")
            }

            $ext = $file.Extension.ToLowerInvariant()
            if ($ext -eq '.js' -or $ext -eq '.html') {
                if ([System.Text.RegularExpressions.Regex]::IsMatch($text, '(?i)\beval\s*\(')) {
                    $failures.Add("${rel}: contains disallowed eval(...).")
                }
                if ([System.Text.RegularExpressions.Regex]::IsMatch($text, '(?i)\bnew\s+Function\s*\(')) {
                    $failures.Add("${rel}: contains disallowed new Function(...).")
                }
            }

            if ($ext -eq '.html') {
                if ([System.Text.RegularExpressions.Regex]::IsMatch($text, '(?i)<style\b')) {
                    $failures.Add("${rel}: contains disallowed <style> tag.")
                }

                $scriptMatches = [System.Text.RegularExpressions.Regex]::Matches(
                    $text,
                    '(?is)<script\b([^>]*)>(.*?)</script>'
                )
                foreach ($m in $scriptMatches) {
                    $attrs = $m.Groups[1].Value
                    $body = $m.Groups[2].Value
                    if (-not [System.Text.RegularExpressions.Regex]::IsMatch($attrs, '(?i)\bsrc\s*=')) {
                        $failures.Add("${rel}: <script> tag is missing src attribute.")
                    }
                    if (-not [string]::IsNullOrWhiteSpace($body)) {
                        $failures.Add("${rel}: inline <script> body is not allowed.")
                    }
                }

                $openScriptCount = [System.Text.RegularExpressions.Regex]::Matches($text, '(?i)<script\b').Count
                if ($openScriptCount -ne $scriptMatches.Count) {
                    $failures.Add("${rel}: malformed or unclosed <script> tag detected.")
                }

                $tagMatches = [System.Text.RegularExpressions.Regex]::Matches($text, '<[a-zA-Z][^>]*>')
                foreach ($tm in $tagMatches) {
                    if ([System.Text.RegularExpressions.Regex]::IsMatch($tm.Value, '(?i)\s+on[a-z]+\s*=')) {
                        $failures.Add("${rel}: inline on*= event handler attribute is not allowed.")
                        break
                    }
                }
            }
        }

        if ($failures.Count -eq 0) {
            $pubNote = if ($publicFiles.Count -gt 0) {
                "$($publicFiles.Count) public asset(s) passed CSP scan"
            } else {
                'dashboard/public not populated yet (0 public files scanned)'
            }
            Write-Host "[OK] dashboard.ps1 CRLF+ASCII, $($dashFiles.Count) dashboard file(s), $jsCount JS syntax check(s), $pubNote."
            return 0
        }
    }

    foreach ($f in $failures) {
        Write-Error -Message $f -ErrorAction Continue
    }
    return 1
}

function Open-DashboardUrl {
    param(
        [Parameter(Mandatory)]
        [string]$Url
    )
    if ($IsWindows) {
        Start-Process -FilePath $Url | Out-Null
    } elseif ($IsMacOS) {
        & open $Url
    } else {
        & xdg-open $Url
    }
}

$claudeParamNames = @('Claude7d', 'Claude7dFable', 'Claude5h', 'ClaudeBucket', 'ClaudeResetAt', 'Claude5hResetAt')
$hasClaudeQuotaArgs = $false
foreach ($name in $claudeParamNames) {
    if ($PSBoundParameters.ContainsKey($name)) {
        $hasClaudeQuotaArgs = $true
        break
    }
}

if ($hasClaudeQuotaArgs -and (
    $Check -or
    $Once -or
    $PSBoundParameters.ContainsKey('Port') -or
    $PSBoundParameters.ContainsKey('NoOpen') -or
    ($PSBoundParameters.ContainsKey('SnapshotQuota') -and -not $SnapshotQuota)
)) {
    throw 'Claude quota snapshot parameters cannot be combined with -Check, -Once, -Port, -NoOpen, or -SnapshotQuota:$false.'
}

if ($Check) {
    $code = Invoke-DashboardCheck
    exit $code
}

$nodeExe = Resolve-NodePath

if ($hasClaudeQuotaArgs) {
    $quotaScript = Join-Path $DashboardDir 'quota-snapshot.js'
    if (-not (Test-Path -LiteralPath $quotaScript -PathType Leaf)) {
        throw "Quota snapshot script not found at $(Get-NormalizedRelPath -FullPath $quotaScript)."
    }
    $quotaArgs = [System.Collections.Generic.List[string]]::new()
    $quotaArgs.Add('--claude')

    $pctSpecs = @(
        @{ Name = 'Claude7d'; Flag = '--claude-7d'; Value = $Claude7d },
        @{ Name = 'Claude7dFable'; Flag = '--claude-7d-fable'; Value = $Claude7dFable },
        @{ Name = 'Claude5h'; Flag = '--claude-5h'; Value = $Claude5h }
    )
    foreach ($spec in $pctSpecs) {
        if ($PSBoundParameters.ContainsKey($spec.Name)) {
            if ($null -eq $spec.Value) {
                throw "-$($spec.Name) requires a numeric value between 0 and 100."
            }
            $v = [double]$spec.Value
            if ([double]::IsNaN($v) -or [double]::IsInfinity($v) -or $v -lt 0 -or $v -gt 100) {
                throw "-$($spec.Name) must be a finite number between 0 and 100 (got $v)."
            }
            $quotaArgs.Add($spec.Flag)
            $quotaArgs.Add($v.ToString([System.Globalization.CultureInfo]::InvariantCulture))
        }
    }
    if ($PSBoundParameters.ContainsKey('ClaudeBucket')) {
        if ($null -eq $ClaudeBucket -or $ClaudeBucket.Count -eq 0) {
            throw '-ClaudeBucket requires at least one <name>=<pct> entry.'
        }
        $bucketCount = 0
        foreach ($entry in $ClaudeBucket) {
            if ($null -eq $entry) {
                throw '-ClaudeBucket contains an empty entry; expected <name>=<pct>.'
            }
            foreach ($rawSeg in ([string]$entry).Split(',')) {
                $seg = $rawSeg.Trim()
                if ([string]::IsNullOrEmpty($seg)) {
                    throw '-ClaudeBucket contains an empty segment; expected comma-separated <name>=<pct> entries.'
                }
                $quotaArgs.Add('--claude-bucket')
                $quotaArgs.Add($seg)
                $bucketCount++
            }
        }
        if ($bucketCount -eq 0) {
            throw '-ClaudeBucket requires at least one <name>=<pct> entry.'
        }
    }
    if ($PSBoundParameters.ContainsKey('ClaudeResetAt')) {
        $quotaArgs.Add('--claude-reset-at')
        $quotaArgs.Add($(if ($null -eq $ClaudeResetAt) { '' } else { [string]$ClaudeResetAt }))
    }
    if ($PSBoundParameters.ContainsKey('Claude5hResetAt')) {
        $quotaArgs.Add('--claude-5h-reset-at')
        $quotaArgs.Add($(if ($null -eq $Claude5hResetAt) { '' } else { [string]$Claude5hResetAt }))
    }

    $quotaArgArr = $quotaArgs.ToArray()
    & $nodeExe $quotaScript @quotaArgArr
    exit $LASTEXITCODE
}

if ($SnapshotQuota) {
    $quotaScript = Join-Path $DashboardDir 'quota-snapshot.js'
    if (-not (Test-Path -LiteralPath $quotaScript -PathType Leaf)) {
        throw "Quota snapshot script not found at $(Get-NormalizedRelPath -FullPath $quotaScript)."
    }
    & $nodeExe $quotaScript '--antigravity'
    exit $LASTEXITCODE
}

if (-not (Test-Path -LiteralPath $ServerScript -PathType Leaf)) {
    throw "Dashboard server script not found at $(Get-NormalizedRelPath -FullPath $ServerScript)."
}

if ($Once) {
    & $nodeExe $ServerScript '--once'
    exit $LASTEXITCODE
}

$portExplicit = $PSBoundParameters.ContainsKey('Port')
$psi = [System.Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $nodeExe
[void]$psi.ArgumentList.Add($ServerScript)
[void]$psi.ArgumentList.Add('--port')
[void]$psi.ArgumentList.Add([string]$Port)
if (-not $portExplicit) {
    [void]$psi.ArgumentList.Add('--port-fallback')
}
$psi.WorkingDirectory = $RepoRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $false

$proc = $null
try {
    $proc = [System.Diagnostics.Process]::Start($psi)
    if ($null -eq $proc) {
        throw 'Failed to start dashboard server process.'
    }

    $ready = $null
    while ($null -eq $ready) {
        $line = $proc.StandardOutput.ReadLine()
        if ($null -eq $line) {
            break
        }
        $trimmed = $line.Trim()
        if (-not $trimmed) {
            continue
        }
        try {
            $parsed = $trimmed | ConvertFrom-Json -ErrorAction Stop
            if ($null -ne $parsed -and $parsed.status -eq 'listening' -and $parsed.url) {
                $ready = $parsed
                break
            }
        } catch {
            Write-Host $trimmed
        }
    }

    if ($null -eq $ready) {
        if (-not $proc.HasExited) {
            $proc.WaitForExit(2000) | Out-Null
        }
        $exitCode = if ($proc.HasExited) { $proc.ExitCode } else { 1 }
        throw "Dashboard server exited before emitting readiness payload (exit code $exitCode)."
    }

    Write-Host "Token Governor dashboard listening on http://127.0.0.1:$($ready.port)/ (Press Ctrl+C to stop)"
    if ($NoOpen) {
        Write-Host "Launch URL: $($ready.url)"
    } else {
        Open-DashboardUrl -Url ([string]$ready.url)
    }

    while (-not $proc.WaitForExit(200)) {
        # Yield periodically so Ctrl+C cancels promptly across platforms.
    }
    exit $proc.ExitCode
} finally {
    if ($null -ne $proc) {
        try {
            if (-not $proc.HasExited) {
                $proc.Kill($true)
                $proc.WaitForExit(2000) | Out-Null
            }
        } catch {
            # Ignore teardown race if child already exited.
        }
        $proc.Dispose()
    }
}
