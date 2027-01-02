# Only pack here. Publishing credentials belong exclusively to the push step.
param(
  [Parameter(Mandatory)][ValidatePattern('^v\d+\.\d+\.\d+$')][string]$Tag,
  [Parameter(Mandatory)][string]$OutDir,
  [string]$InstallerDir = 'artifacts',
  [string]$TemplateDir = 'choco'
)
$ErrorActionPreference = 'Stop'
$version = $Tag.Substring(1)
$exeName = "BetterAgentTerminal.Setup.$version.exe"
$files = @(Get-ChildItem -LiteralPath $InstallerDir -File -Recurse -Filter '*.exe')
if ($files.Count -ne 1 -or $files[0].Name -cne $exeName -or $files[0].Length -eq 0) {
  throw "Expected one non-empty $exeName"
}
$checksum = (Get-FileHash -LiteralPath $files[0].FullName -Algorithm SHA256).Hash
$toolsDir = Join-Path $OutDir 'tools'
New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
$spec = 'better-agent-terminal.nuspec'
$script = 'tools/chocolateyinstall.ps1'
$nuspec = Get-Content -LiteralPath (Join-Path $TemplateDir $spec) -Raw
$install = Get-Content -LiteralPath (Join-Path $TemplateDir $script) -Raw
if ($nuspec -notmatch '<version>[^<]+</version>' -or !$install.Contains('__CHECKSUM64__') -or !$install.Contains('__EXE_NAME__')) {
  throw 'Unexpected Chocolatey template'
}
$nuspec = $nuspec -replace '<version>[^<]+</version>', "<version>$version</version>"
$install = $install.Replace('__CHECKSUM64__', $checksum).Replace('__EXE_NAME__', $exeName)
Set-Content -LiteralPath (Join-Path $OutDir $spec) -Value $nuspec -Encoding utf8
Set-Content -LiteralPath (Join-Path $OutDir $script) -Value $install -Encoding utf8
choco pack (Join-Path $OutDir $spec) --output-directory $OutDir
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath (Join-Path $OutDir "better-agent-terminal.$version.nupkg"))) {
  throw "Chocolatey pack failed ($LASTEXITCODE)"
}
