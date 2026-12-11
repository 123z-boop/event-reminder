$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$outputRoot = Join-Path $projectRoot 'deliverables'
$buildStamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$bundlePath = Join-Path $outputRoot ('event-reminder-verification-' + $buildStamp)
New-Item -ItemType Directory -Path $bundlePath -Force | Out-Null
# Explicit allowlist: runtime/, vaults, git metadata and caches are never packaged.
$include = @('src','web','scripts','docs','README.md','package.json','package-lock.json','tsconfig.json','.gitignore')
foreach ($item in $include) { Copy-Item -LiteralPath (Join-Path $projectRoot $item) -Destination $bundlePath -Recurse }
Get-ChildItem -LiteralPath $projectRoot -Filter '*.cmd' -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $bundlePath }
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$runtimePath = Join-Path $bundlePath 'runtime-node'
New-Item -ItemType Directory -Path $runtimePath -Force | Out-Null
Copy-Item -LiteralPath $nodePath -Destination (Join-Path $runtimePath 'node.exe')
$zipPath = $bundlePath + '-windows-x64.zip'
Compress-Archive -LiteralPath $bundlePath -DestinationPath $zipPath -CompressionLevel Optimal
$stream = [System.IO.File]::OpenRead($zipPath)
$sha256 = [System.Security.Cryptography.SHA256]::Create()
try { $hash = [System.BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-','') }
finally { $stream.Dispose(); $sha256.Dispose() }
Set-Content -LiteralPath ($zipPath + '.sha256') -Value ($hash + '  ' + [System.IO.Path]::GetFileName($zipPath)) -Encoding ASCII
Write-Output $zipPath
