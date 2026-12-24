import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getBuiltinAdapters } from '../../src/adapters/registry';
import { loadCanonicalHarness, scaffoldSsotRepo } from '../../src/core/loader';
import { scanRepoForSecrets } from '../../src/core/secret-guard';
import { readLocalSecretsEnv } from '../../src/core/secret-resolver';
import { runImport } from '../../src/importer/importer';
import { createRuntimeContext } from '../../src/types/os';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('reverse importer with secret scrubbing & deduplication', () => {
  it('extracts configs across existing agent dirs and scrubs all plaintext secrets into local secrets.env', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-imp-home-'));
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-imp-repo-'));
    tempDirs.push(homeDir, repoDir);

    await scaffoldSsotRepo(repoDir);

    // Seed fake Claude Code config with a real-looking secret token
    await fs.mkdir(path.join(homeDir, '.claude', 'skills', 'shared-skill'), { recursive: true });
    await fs.mkdir(path.join(homeDir, '.claude', 'commands'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.claude', 'CLAUDE.md'),
      '# Shared Rule\nAlways write tests.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(homeDir, '.claude', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Shared workflow\n---\n\nDo step 1.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(homeDir, '.claude', 'commands', 'ship.md'),
      '---\ndescription: Ship PR\n---\n\nRun checks and ship $ARGUMENTS\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        oauthAccount: { email: 'me@example.com' },
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: {
              GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_1234567890abcdefghij1234567890abcd',
            },
          },
        },
      }),
      'utf8',
    );

    // Seed duplicate rule & skill in ~/.agents/ to verify deduplication
    await fs.mkdir(path.join(homeDir, '.agents', 'skills', 'shared-skill'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.agents', 'AGENTS.md'),
      '# Shared Rule\nAlways write tests.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(homeDir, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Shared workflow\n---\n\nDo step 1.\n',
      'utf8',
    );

    // Seed Codex config.toml with HTTP MCP + Bearer token
    await fs.mkdir(path.join(homeDir, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.codex', 'config.toml'),
      `model = "gpt-5"\n\n[mcp_servers.remote_api]\nurl = "https://api.example.com/mcp"\n[mcp_servers.remote_api.http_headers]\nAuthorization = "Bearer live_bearer_secret_token_9876543210"\n`,
      'utf8',
    );

    const runtime = createRuntimeContext({ homeDir, platform: 'linux', env: {} });
    const summary = await runImport({
      repoPath: repoDir,
      adapters: getBuiltinAdapters(),
      runtime,
      dryRun: false,
    });

    // Deduplicated rule and skill (1 each instead of 2)
    expect(summary.rules).toHaveLength(1);
    expect(summary.skills).toHaveLength(1);
    expect(summary.commands).toHaveLength(1);
    expect(summary.mcpServers).toHaveLength(2);
    expect(summary.scrubbedSecretKeys.length).toBeGreaterThanOrEqual(2);

    // Zero plaintext secrets anywhere inside the SSOT repo!
    const leakFindings = await scanRepoForSecrets(repoDir);
    expect(leakFindings).toHaveLength(0);

    // Verify extracted secrets exist ONLY in ~/.harnessctl/secrets.env
    const localSecrets = await readLocalSecretsEnv(homeDir);
    expect(Object.values(localSecrets)).toContain('ghp_1234567890abcdefghij1234567890abcd');
    expect(Object.values(localSecrets)).toContain('live_bearer_secret_token_9876543210');

    // Verify SSOT repo loads cleanly with zero validation issues
    const { harness, issues } = await loadCanonicalHarness(repoDir);
    expect(issues).toHaveLength(0);
    expect(harness.mcp.github?.env.GITHUB_PERSONAL_ACCESS_TOKEN).toMatch(/^\$\{secret:[A-Z0-9_]+\}$/);
    expect(harness.mcp.remote_api?.headers.Authorization).toMatch(/^Bearer \$\{secret:[A-Z0-9_]+\}$/);
  });
});
