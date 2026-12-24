import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from './paths';

export function renderWindowsBootstrapScript(repoUrl: string): string {
  const safeUrl = repoUrl || '<YOUR_HARNESS_GIT_REPO_URL>';
  return `#Requires -Version 5.1
<#
  harnessctl Windows Bootstrap Script
  Installs Git + Node.js >= 24.7 (via winget) if missing, then initializes your harness SSOT.
  Usage:
    powershell -ExecutionPolicy Bypass -File .\\bootstrap.ps1 -RepoUrl "${safeUrl}"
#>
param(
  [string]$RepoUrl = "${safeUrl}"
)

$ErrorActionPreference = "Stop"

function Ensure-Command($name, $wingetId) {
  if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
    Write-Host "[harnessctl] Installing $name via winget ($wingetId)..." -ForegroundColor Cyan
    winget install --id $wingetId -e --accept-source-agreements --accept-package-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
  } else {
    Write-Host "[harnessctl] Found $name." -ForegroundColor Green
  }
}

Ensure-Command "git" "Git.Git"
Ensure-Command "node" "OpenJS.NodeJS.LTS"

if (-not (Get-Command "harnessctl" -ErrorAction SilentlyContinue)) {
  Write-Host "[harnessctl] Running harnessctl init via npx..." -ForegroundColor Cyan
  npx --yes @lvh1012/harnessctl init $RepoUrl
} else {
  harnessctl init $RepoUrl
}
`;
}

export function renderUnixBootstrapScript(repoUrl: string): string {
  const safeUrl = repoUrl || '<YOUR_HARNESS_GIT_REPO_URL>';
  return `#!/usr/bin/env bash
set -euo pipefail

# harnessctl macOS / Linux Bootstrap Script
# Installs Git + Node.js >= 24.7 if missing, then initializes your harness SSOT.
REPO_URL="\${1:-${safeUrl}}"

OS="$(uname -s)"

ensure_deps() {
  if command -v git >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
    echo "[harnessctl] Found git and node."
    return
  fi

  if [[ "$OS" == "Darwin" ]]; then
    if ! command -v brew >/dev/null 2>&1; then
      echo "[harnessctl] Installing Homebrew..."
      /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    fi
    command -v git >/dev/null 2>&1 || brew install git
    command -v node >/dev/null 2>&1 || brew install node
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update
    command -v git >/dev/null 2>&1 || sudo apt-get install -y git
    command -v node >/dev/null 2>&1 || sudo apt-get install -y nodejs npm
  else
    echo "[harnessctl] Please install git and Node.js >= 24.7 manually, then re-run."
    exit 1
  fi
}

ensure_deps

if command -v harnessctl >/dev/null 2>&1; then
  harnessctl init "$REPO_URL"
else
  npx --yes @lvh1012/harnessctl init "$REPO_URL"
fi
`;
}

export async function generateBootstrapScripts(
  repoPath: string,
  repoUrl?: string,
): Promise<{ ps1Path: string; shPath: string }> {
  const bootstrapDir = path.join(repoPath, 'bootstrap');
  await ensureDir(bootstrapDir);

  const ps1Path = path.join(bootstrapDir, 'bootstrap.ps1');
  const shPath = path.join(bootstrapDir, 'bootstrap.sh');

  await fs.writeFile(ps1Path, renderWindowsBootstrapScript(repoUrl ?? ''), 'utf8');
  await fs.writeFile(shPath, renderUnixBootstrapScript(repoUrl ?? ''), 'utf8');

  if (process.platform !== 'win32') {
    await fs.chmod(shPath, 0o755).catch(() => undefined);
  }

  return { ps1Path, shPath };
}
