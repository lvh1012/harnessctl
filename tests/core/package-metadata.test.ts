import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCli } from '../../src/cli';
import {
  renderUnixBootstrapScript,
  renderWindowsBootstrapScript,
} from '../../src/core/bootstrap-gen';

describe('package metadata and CLI version sync', () => {
  it('syncs CLI version with package.json', async () => {
    const pkgPath = path.resolve(import.meta.dirname, '../../package.json');
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as {
      name: string;
      version: string;
      bin: Record<string, string>;
      publishConfig?: { access?: string; provenance?: boolean };
    };

    const program = buildCli();
    expect(program.version()).toBe(pkg.version);
    expect(pkg.name).toBe('@lvh1012/harnessctl');
    expect(pkg.bin.harnessctl).toBe('./dist/cli.js');
    expect(pkg.publishConfig).toEqual({ access: 'public', provenance: true });
  });

  it('references the scoped npm package in generated bootstrap scripts', () => {
    const repoUrl = 'git@github.com:lvh1012/my-harness.git';
    const ps1 = renderWindowsBootstrapScript(repoUrl);
    const sh = renderUnixBootstrapScript(repoUrl);

    expect(ps1).toContain('npx --yes @lvh1012/harnessctl init');
    expect(sh).toContain('npx --yes @lvh1012/harnessctl init');
    expect(ps1).not.toContain('npx --yes harnessctl init');
    expect(sh).not.toContain('npx --yes harnessctl init');
  });
});
