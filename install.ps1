# Installs the work-settings template for the current user:
#   1. registers the marketplace (this folder by default, or the GitHub source you pass),
#   2. installs the "globale" plugin at user scope,
#   3. copies Globale/templates/CLAUDE.md to ~/.claude/CLAUDE.md ONLY if that file does not exist.
# Stack plugins and third-party entries are installed by hand, per project: see README.md.
#
# Usage (with your normal execution policy; this script never changes it):
#   .\install.ps1
#   .\install.ps1 -Source AlRivoli/claude-work-settings-template#v0.2.2
param(
    [string]$Source = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'

# Every command is printed before it runs, so you see exactly what touches your profile.
function Invoke-Claude([string[]]$CommandArgs) {
    Write-Host ("> claude " + ($CommandArgs -join ' '))
    & claude @CommandArgs
    if ($LASTEXITCODE -ne 0) { throw "claude exited with code $LASTEXITCODE" }
}

Invoke-Claude @('plugin', 'marketplace', 'add', $Source, '--scope', 'user')
Invoke-Claude @('plugin', 'install', 'globale@work-settings', '--scope', 'user')

$configDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
$template = Join-Path $PSScriptRoot 'Globale/templates/CLAUDE.md'
$target = Join-Path $configDir 'CLAUDE.md'

if (Test-Path -LiteralPath $target) {
    Write-Host "$target already exists: left untouched. Compare it with $template."
} else {
    Write-Host "> New-Item -ItemType Directory -Force '$configDir'"
    New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    Write-Host "> copy '$template' -> '$target' (no overwrite)"
    # overwrite = $false: fails instead of replacing a file created in the meantime.
    [System.IO.File]::Copy($template, $target, $false)
    Write-Host "Done. Open $target and replace <YOUR LANGUAGE> with the language you want replies in."
}
