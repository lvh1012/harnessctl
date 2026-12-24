import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import semver from 'semver';
import type { ToolInstallSpec, ToolSpec } from '../types/canonical';
import type { Platform } from '../types/os';

const execAsync = promisify(exec);

export interface ToolCheckResult {
  tool: ToolSpec;
  installed: boolean;
  version?: string;
  meetsMinVersion: boolean;
  rawOutput?: string;
  error?: string;
}

export interface ResolvedInstallCommand {
  manager: ToolInstallSpec['manager'];
  command: string;
  args: string[];
  displayCommand: string;
  useShell: boolean;
}

export function extractVersionFromOutput(output: string, customRegex?: string): string | undefined {
  if (customRegex) {
    const m = output.match(new RegExp(customRegex));
    if (m && (m[1] || m[0])) {
      return semver.coerce(m[1] ?? m[0])?.version ?? (m[1] ?? m[0]);
    }
  }
  const generic = output.match(/v?(\d+\.\d+(?:\.\d+)?)/);
  if (generic && generic[1]) {
    return semver.coerce(generic[1])?.version ?? generic[1];
  }
  return undefined;
}

export function compareMinVersion(detected: string | undefined, minVersion: string | undefined): boolean {
  if (!minVersion) return true;
  if (!detected) return false;
  const coercedDetected = semver.coerce(detected);
  const coercedMin = semver.coerce(minVersion);
  if (!coercedDetected || !coercedMin) return true;
  return semver.gte(coercedDetected, coercedMin);
}

export async function checkTool(tool: ToolSpec): Promise<ToolCheckResult> {
  try {
    const { stdout, stderr } = await execAsync(tool.verify.command, {
      timeout: 15000,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    const version = extractVersionFromOutput(combined, tool.verify.versionRegex);
    const meetsMinVersion = compareMinVersion(version, tool.verify.minVersion);
    return {
      tool,
      installed: true,
      version,
      meetsMinVersion,
      rawOutput: combined.split(/\r?\n/)[0],
    };
  } catch (err) {
    return {
      tool,
      installed: false,
      meetsMinVersion: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function resolveInstallSpec(
  tool: ToolSpec,
  platform: Platform,
): ToolInstallSpec | undefined {
  return tool.install[platform] ?? tool.install.all;
}

export function buildInstallCommand(
  spec: ToolInstallSpec,
  platform: Platform,
): ResolvedInstallCommand {
  const pkg = spec.package ?? '';
  const extra = spec.args ?? [];

  switch (spec.manager) {
    case 'winget':
      return {
        manager: 'winget',
        command: 'winget',
        args: ['install', '--id', pkg, '-e', '--accept-source-agreements', '--accept-package-agreements', ...extra],
        displayCommand: `winget install --id ${pkg} -e`,
        useShell: platform === 'windows',
      };
    case 'scoop':
      return {
        manager: 'scoop',
        command: 'scoop',
        args: ['install', pkg, ...extra],
        displayCommand: `scoop install ${pkg}`,
        useShell: platform === 'windows',
      };
    case 'brew':
      return {
        manager: 'brew',
        command: 'brew',
        args: ['install', pkg, ...extra],
        displayCommand: `brew install ${pkg}`,
        useShell: false,
      };
    case 'apt':
      return {
        manager: 'apt',
        command: 'sudo',
        args: ['apt-get', 'install', '-y', pkg, ...extra],
        displayCommand: `sudo apt-get install -y ${pkg}`,
        useShell: false,
      };
    case 'dnf':
      return {
        manager: 'dnf',
        command: 'sudo',
        args: ['dnf', 'install', '-y', pkg, ...extra],
        displayCommand: `sudo dnf install -y ${pkg}`,
        useShell: false,
      };
    case 'pacman':
      return {
        manager: 'pacman',
        command: 'sudo',
        args: ['pacman', '-S', '--noconfirm', pkg, ...extra],
        displayCommand: `sudo pacman -S --noconfirm ${pkg}`,
        useShell: false,
      };
    case 'npm':
      return {
        manager: 'npm',
        command: 'npm',
        args: ['install', '-g', pkg, ...extra],
        displayCommand: `npm install -g ${pkg}`,
        useShell: platform === 'windows',
      };
    case 'pnpm':
      return {
        manager: 'pnpm',
        command: 'pnpm',
        args: ['add', '-g', pkg, ...extra],
        displayCommand: `pnpm add -g ${pkg}`,
        useShell: platform === 'windows',
      };
    case 'uv':
      return {
        manager: 'uv',
        command: 'uv',
        args: ['tool', 'install', pkg, ...extra],
        displayCommand: `uv tool install ${pkg}`,
        useShell: platform === 'windows',
      };
    case 'pip':
      return {
        manager: 'pip',
        command: 'pip',
        args: ['install', '--user', pkg, ...extra],
        displayCommand: `pip install --user ${pkg}`,
        useShell: platform === 'windows',
      };
    case 'cargo':
      return {
        manager: 'cargo',
        command: 'cargo',
        args: ['install', pkg, ...extra],
        displayCommand: `cargo install ${pkg}`,
        useShell: platform === 'windows',
      };
    case 'script': {
      const cmd = spec.command ?? pkg;
      return {
        manager: 'script',
        command: cmd,
        args: extra,
        displayCommand: cmd,
        useShell: true,
      };
    }
  }
}

export async function runInstallTool(
  tool: ToolSpec,
  platform: Platform,
): Promise<{ success: boolean; command: string; exitCode: number; checkAfter: ToolCheckResult }> {
  const spec = resolveInstallSpec(tool, platform);
  if (!spec) {
    throw new Error(`Tool '${tool.id}' has no installer defined for platform '${platform}'.`);
  }

  const resolved = buildInstallCommand(spec, platform);

  const exitCode = await new Promise<number>((resolve) => {
    const child = spawn(resolved.command, resolved.args, {
      stdio: 'inherit',
      shell: resolved.useShell,
    });
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });

  const checkAfter = await checkTool(tool);
  return {
    success: exitCode === 0 && checkAfter.installed,
    command: resolved.displayCommand,
    exitCode,
    checkAfter,
  };
}
