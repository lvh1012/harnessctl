# `harnessctl`

[![CI](https://github.com/lvh1012/harnessctl/actions/workflows/ci.yml/badge.svg)](https://github.com/lvh1012/harnessctl/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@lvh1012/harnessctl)](https://www.npmjs.com/package/@lvh1012/harnessctl)
[![license](https://img.shields.io/npm/l/@lvh1012/harnessctl)](./LICENSE)

A cross-platform **Git-backed Single Source of Truth (SSOT)** manager for your AI coding agent harness.

Define your global **rules**, **skills**, **commands**, **subagents**, **MCP servers**, **hooks**, **agent overrides**, **CLI/runtime tools**, and **secret templates** once in a private Git repository — then compile, smart-merge, and bootstrap them onto any Windows, macOS, or Linux machine and any coding agent.

## Built-in Coding Agent Adapters

| Adapter ID | Global Target Path(s) | Rules | Skills | Commands | Subagents | MCP | Hooks | Overrides |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `agents-standard` | `~/.agents/` | Yes | Yes | — | — | — | — | — |
| `claude-code` | `~/.claude/`, `~/.claude.json` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `codex` | `~/.codex/` (`config.toml`, `AGENTS.md`, `skills/`, `prompts/`) | Yes | Yes | Yes | — | Yes | Yes | Yes |
| `antigravity` | `~/.gemini/config/` (`rules/`, `skills/`, `agents/`, `hooks.json`, `mcp_config.json`) | Yes | Yes | Yes (→ skills) | Yes | Yes | Yes | Yes |
| `gemini-cli` | `~/.gemini/` (`GEMINI.md`, `settings.json`, `commands/*.toml`, `skills/`, `agents/`) | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| `copilot` | `~/.copilot/` (`copilot-instructions.md`, `instructions/`, `skills/`, `agents/`, `mcp-config.json`) | Yes | Yes | — | Yes | Yes | — | Yes |

### Extending to Any Other Coding Agent

Drop a declarative YAML adapter spec (`adapters/<agent>.adapter.yaml`) or a JavaScript ESM plugin (`adapters/<agent>.adapter.mjs`) directly into your SSOT Git repository:

```bash
harnessctl adapter new cursor      # generates adapters/cursor.adapter.yaml
harnessctl adapter new opencode    # supports YAML spec or JS plugin
```

## Quick Start

> **Prerequisites:** Node.js `>= 24.7.0` (required for native `node:crypto` Argon2id vault KDF) and Git.

### Installation

```bash
npm install -g @lvh1012/harnessctl
# or
pnpm add -g @lvh1012/harnessctl
# or run without global install
npx @lvh1012/harnessctl
```

### 1. First-Time Setup (Capture Your Current Machine)

```bash
harnessctl init
```

Or run the interactive TUI control center anytime with no arguments:

```bash
harnessctl
```

### 2. Setting Up a Brand-New Computer

```bash
harnessctl init git@github.com:<you>/my-agent-harness.git
```

Or run the generated 1-line bootstrapper inside your SSOT repo (`bootstrap/bootstrap.ps1` on Windows, `bootstrap/bootstrap.sh` on macOS/Linux).

## Key Commands

| Command | Description |
| :--- | :--- |
| `harnessctl` | Open interactive `@clack/prompts` control center |
| `harnessctl init [git-url]` | Setup wizard (create new SSOT + import, or clone existing SSOT on a new machine) |
| `harnessctl import [--dry-run]` | Reverse-import existing configs from local agents with automatic secret scrubbing |
| `harnessctl doctor` | Check Git health, `tools.yaml` runtimes/CLIs, secrets, leak guard, and agent drift |
| `harnessctl install` | Interactively install missing CLIs/runtimes for the current OS (`winget`/`brew`/`apt`/`npm`/`uv`) |
| `harnessctl plan` (`diff`) | Preview compiled changes, secret-masked unified diffs, and compatibility report |
| `harnessctl apply` | Compile & Smart-Merge SSOT to enabled agents (auto-backups & tracks lockfile) |
| `harnessctl rollback [id]` | Restore any previous backup snapshot from `~/.harnessctl/backups/` |
| `harnessctl status \| pull \| push \| sync` | Git synchronization protected by Secret Leak Guard |
| `harnessctl secrets list \| set \| scan` | Manage local secrets (`~/.harnessctl/secrets.env`) and scan SSOT for leaks |
| `harnessctl secrets vault lock \| unlock` | Encrypt/decrypt secrets with built-in AES-256-GCM + Argon2id (`secrets.enc.json`) |
| `harnessctl adapter list \| new <id>` | Inspect or scaffold custom YAML/JS adapters |
| `harnessctl validate` | Validate all SSOT YAML/Markdown schemas and adapters |
| `harnessctl bootstrap generate` | Generate `bootstrap/bootstrap.ps1` and `bootstrap/bootstrap.sh` |

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm pack:check
```

## Releasing

Releases are automated via GitHub Actions ([`.github/workflows/release.yml`](./.github/workflows/release.yml)) using **npm Trusted Publishing (OIDC)** with cryptographic **Provenance** (no long-lived `NPM_TOKEN` secret required).

### One-Time Initial Setup (First Publish Only)

Because npm Trusted Publishing requires the package to exist on npmjs.org before binding a workflow:

1. Publish the initial version manually once:
   ```bash
   npm login
   npm publish --access public
   ```
2. Open `https://www.npmjs.com/package/@lvh1012/harnessctl/access` → **Trusted Publisher** → **GitHub Actions**:
   - **Organization or user**: `lvh1012`
   - **Repository**: `harnessctl`
   - **Workflow filename**: `release.yml`
   - **Environment name**: *(leave blank)*

### Publishing New Versions

Bump the SemVer version (which creates both the version commit and matching `vX.Y.Z` Git tag) and push:

```bash
pnpm version patch   # or: minor | major | prerelease --preid=beta
git push origin main --follow-tags
```

Pushing a `v*.*.*` tag automatically verifies the release (`typecheck`, `test`, `build`, tag/version match), publishes `@lvh1012/harnessctl` to npmjs.org with Provenance, and creates a GitHub Release with auto-generated release notes.
