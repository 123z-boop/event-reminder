param([ValidateSet('admin','phone','school')][string]$Mode = 'admin')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
Set-Location -LiteralPath $projectRoot
$nodePath = Join-Path $projectRoot 'runtime-node\node.exe'
if (-not (Test-Path -LiteralPath $nodePath)) {
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($null -eq $nodeCommand) { throw 'Node.js 24.12+ is required. Install Node.js 24 from https://nodejs.org/ or use the bundled Windows package.' }
    $nodePath = $nodeCommand.Source
}
$nodeVersion = & $nodePath -p 'process.versions.node'
$parsedVersion = [version]$nodeVersion
if ($parsedVersion.Major -ne 24 -or $parsedVersion.Minor -lt 12) { throw 'Please use Node.js 24.12 or a later Node.js 24 release.' }
$entry = switch ($Mode) { 'admin' { 'src\main.ts' } 'phone' { 'src\phone-probe.ts' } 'school' { 'src\network-probe.ts' } }
& $nodePath (Join-Path $projectRoot $entry)
exit $LASTEXITCODE
