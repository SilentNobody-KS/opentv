# Verify what NSIS actually installs, including its embedded uninstaller.
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'Signing.psm1') -Force
$timestampOrganizations = Get-TimestampOrganizations (Get-SigningConfig)
$vendors = Get-Content -Raw -LiteralPath (Join-Path $env:RUNNER_TEMP 'opentv-vendors.json') |
    ConvertFrom-Json -AsHashtable

function Test-SignedFile([string]$Path, [string]$RelativePath) {
    $vendor = $RelativePath -and $vendors.ContainsKey($RelativePath)
    # /tw fails our own files without a timestamp. Vendor files keep their original signatures.
    $timestamp = @(if (!$vendor) { '/tw' })
    & $env:SIGNTOOL_PATH verify /pa /all @timestamp $Path *> $null
    if ($LASTEXITCODE -ne 0) { throw "SignTool verification failed for $Path" }

    if ($vendor) {
        if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $vendors[$RelativePath]) {
            throw "Installed vendor binary differs from the verified original at $Path"
        }
        Write-Host "Verified original vendor signature on $RelativePath"
        return
    }

    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    $cert = $signature.SignerCertificate
    if ($signature.Status -ne 'Valid' -or
        $cert.Issuer -notlike '*Certum*' -or $cert.Subject -notlike $env:WINDOWS_PUBLISHER -or
        ($script:thumbprint -and $cert.Thumbprint -ne $script:thumbprint)) {
        throw "Invalid signature or unexpected Certum publisher on $Path"
    }
    # SignTool validates trust. Bind the countersigner to a configured TSA operator as well.
    if (!(Test-TimestampIssuer $signature.TimeStamperCertificate $timestampOrganizations)) {
        throw "Missing or unexpected timestamp authority on $Path"
    }
    $script:thumbprint = $cert.Thumbprint
    if (!$RelativePath) { $script:publisher = $cert.GetNameInfo('SimpleName', $false) }
    Write-Host "Verified Certum signature and timestamp on $Path"
}

$installer = @(Get-ChildItem -File desktop/release/*-setup.exe)
if ($installer.Count -ne 1) { throw 'Expected exactly one NSIS installer.' }
Test-SignedFile $installer[0].FullName

$root = Join-Path $env:RUNNER_TEMP 'OpenTV-install'
$install = Start-Process $installer[0].FullName -ArgumentList "/S /currentuser /D=$root" -Wait -PassThru
if ($install.ExitCode -ne 0) { throw "NSIS installation failed (exit $($install.ExitCode))." }

$updateConfig = Join-Path $root 'resources/app-update.yml'
node desktop/scripts/verify-windows-publisher.mjs $updateConfig $publisher
if ($LASTEXITCODE -ne 0) { throw 'Installed update publisher does not match the installer signer.' }

# Match this installation by its uninstaller, even if another version is present.
$uninstaller = Join-Path $root 'Uninstall OpenTV.exe'
$entries = @(Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
    Where-Object { $_.UninstallString -eq ('"{0}" /currentuser' -f $uninstaller) })
if ($entries.Count -ne 1 -or $entries[0].Publisher -cne $publisher) {
    throw 'Missing uninstall entry or unexpected registered Publisher.'
}

foreach ($file in 'OpenTV.exe', 'Uninstall OpenTV.exe', 'resources/app-server/media/ffmpeg.exe',
                  'resources/app-server/media/ffprobe.exe', 'resources/app-server/connector/vela.exe',
                  'resources/app-server/resolver/yt-dlp.exe') {
    if (!(Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) { throw "Missing installed $file" }
}
Get-ChildItem -LiteralPath $root -File -Recurse -Force |
    Where-Object { $_.Extension -in '.exe', '.dll' } |
    ForEach-Object {
        Test-SignedFile $_.FullName ([IO.Path]::GetRelativePath($root, $_.FullName).Replace('\', '/'))
    }

# Exercise the installed, signed one-file executable, including library extraction.
$baseline = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../../shared/yt-dlp.json') | ConvertFrom-Json
$info = [Diagnostics.ProcessStartInfo]::new((Join-Path $root 'resources/app-server/resolver/yt-dlp.exe'))
$info.UseShellExecute = $false
$info.RedirectStandardOutput = $true
$info.Arguments = '--ignore-config --no-plugin-dirs --version'
$tool = [Diagnostics.Process]::Start($info)
try {
    if (!$tool.WaitForExit(30000)) {
        $tool.Kill($true)
        throw 'Installed resolver timed out.'
    }
    if ($tool.ExitCode -ne 0 -or $tool.StandardOutput.ReadToEnd().Trim() -cne $baseline.version) {
        throw 'Installed resolver version check failed.'
    }
} finally { $tool.Dispose() }
