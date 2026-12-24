import { describe, expect, it } from 'vitest';
import {
  buildInstallCommand,
  checkTool,
  compareMinVersion,
  extractVersionFromOutput,
  resolveInstallSpec,
} from '../../src/core/tools-runner';
import type { ToolSpec } from '../../src/types/canonical';

describe('tools-runner', () => {
  it('extracts semver versions from diverse CLI outputs', () => {
    expect(extractVersionFromOutput('v26.15.1')).toBe('26.15.1');
    expect(extractVersionFromOutput('git version 2.47.1.windows.1')).toBe('2.47.1');
    expect(extractVersionFromOutput('uv 0.6.12 (abc123 2026-01-01)')).toBe('0.6.12');
    expect(extractVersionFromOutput('custom tool rev=3.4', 'rev=(\\d+\\.\\d+)')).toBe('3.4.0');
  });

  it('compares minimum version constraints accurately', () => {
    expect(compareMinVersion('26.15.1', '24.7.0')).toBe(true);
    expect(compareMinVersion('24.7.0', '24.7.0')).toBe(true);
    expect(compareMinVersion('24.6.0', '24.7.0')).toBe(false);
    expect(compareMinVersion('22.20.0', '24.7.0')).toBe(false);
    expect(compareMinVersion(undefined, undefined)).toBe(true);
    expect(compareMinVersion(undefined, '1.0.0')).toBe(false);
  });

  it('resolves OS-specific install commands properly', () => {
    const tool: ToolSpec = {
      id: 'git',
      name: 'Git',
      category: 'runtime',
      required: true,
      verify: { command: 'git --version' },
      install: {
        windows: { manager: 'winget', package: 'Git.Git' },
        macos: { manager: 'brew', package: 'git' },
        linux: { manager: 'apt', package: 'git' },
      },
    };

    const winCmd = buildInstallCommand(resolveInstallSpec(tool, 'windows')!, 'windows');
    expect(winCmd.command).toBe('winget');
    expect(winCmd.args).toContain('Git.Git');

    const macCmd = buildInstallCommand(resolveInstallSpec(tool, 'macos')!, 'macos');
    expect(macCmd.displayCommand).toBe('brew install git');

    const linuxCmd = buildInstallCommand(resolveInstallSpec(tool, 'linux')!, 'linux');
    expect(linuxCmd.displayCommand).toBe('sudo apt-get install -y git');
  });

  it('checks real node binary and reports missing binary cleanly', async () => {
    const nodeTool: ToolSpec = {
      id: 'node',
      name: 'Node.js',
      category: 'runtime',
      required: true,
      verify: { command: 'node --version', minVersion: '24.7.0' },
      install: {},
    };
    const okRes = await checkTool(nodeTool);
    expect(okRes.installed).toBe(true);
    expect(okRes.meetsMinVersion).toBe(true);
    expect(okRes.version).toBeTruthy();

    const missingTool: ToolSpec = {
      id: 'nonexistent',
      name: 'Missing CLI',
      category: 'cli',
      required: false,
      verify: { command: '__definitely_nonexistent_harnessctl_bin_xyz__ --version' },
      install: {},
    };
    const missRes = await checkTool(missingTool);
    expect(missRes.installed).toBe(false);
  });
});
