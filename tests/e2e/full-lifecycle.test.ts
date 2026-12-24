import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getBuiltinAdapters } from '../../src/adapters/registry';
import { applyPlan, rollbackBackup } from '../../src/core/applier';
import {
  gitAddCommit,
  gitClone,
  gitInit,
  gitPush,
  gitSetRemote,
  runGit,
} from '../../src/core/git';
import { loadCanonicalHarness, scaffoldSsotRepo } from '../../src/core/loader';
import { buildApplyPlan } from '../../src/core/planner';
import { scanRepoForSecrets } from '../../src/core/secret-guard';
import { readLocalSecretsEnv, writeLocalSecretsEnv } from '../../src/core/secret-resolver';
import { readVaultFile, writeVaultFile } from '../../src/core/vault';
import { runImport } from '../../src/importer/importer';
import { createRuntimeContext } from '../../src/types/os';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('E2E full 2-machine lifecycle (import -> vault -> git push -> fresh machine clone -> apply -> drift -> prune -> rollback)', () => {
  it('migrates a full harness from Machine A to blank Machine B safely via Git', async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-e2e-'));
    tempDirs.push(sandbox);

    const machineAHome = path.join(sandbox, 'machine-a');
    const machineBHome = path.join(sandbox, 'machine-b');
    const bareRemote = path.join(sandbox, 'remote.git');
    const repoA = path.join(machineAHome, '.harnessctl', 'repo');
    const repoB = path.join(machineBHome, '.harnessctl', 'repo');

    await fs.mkdir(machineAHome, { recursive: true });
    await fs.mkdir(machineBHome, { recursive: true });
    await fs.mkdir(bareRemote, { recursive: true });
    await runGit(['init', '--bare'], bareRemote);

    // === MACHINE A: Existing user configs with auth state + secret MCP token ===
    await fs.mkdir(path.join(machineAHome, '.claude', 'skills', 'deploy-check'), { recursive: true });
    await fs.writeFile(
      path.join(machineAHome, '.claude', 'CLAUDE.md'),
      '# Engineering Standards\nAlways run unit tests.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(machineAHome, '.claude', 'skills', 'deploy-check', 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Pre-deployment checklist\n---\n\nVerify migrations and metrics.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(machineAHome, '.claude.json'),
      JSON.stringify({
        oauthAccount: { accountUuid: 'user-a-auth' },
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_machineASecretToken1234567890abcd' },
          },
          postgres: {
            command: 'uvx',
            args: ['mcp-server-postgres'],
          },
        },
      }),
      'utf8',
    );

    const runtimeA = createRuntimeContext({ homeDir: machineAHome, platform: 'linux', env: {} });
    await scaffoldSsotRepo(repoA);
    await runImport({
      repoPath: repoA,
      adapters: getBuiltinAdapters(),
      runtime: runtimeA,
    });

    // Lock scrubbed local secrets into encrypted Git vault
    const secretsA = await readLocalSecretsEnv(machineAHome);
    await writeVaultFile(repoA, secretsA, 'master-pass-2026');

    // Secret Leak Guard must report 0 leaks before pushing
    expect(await scanRepoForSecrets(repoA)).toHaveLength(0);

    // Push SSOT repo to bare Git remote
    await gitInit(repoA);
    await runGit(['config', 'user.email', 'test@harnessctl.local'], repoA);
    await runGit(['config', 'user.name', 'Harness Test'], repoA);
    await gitSetRemote(repoA, bareRemote);
    await gitAddCommit(repoA, 'feat: initial harness SSOT');
    await gitPush(repoA);

    // === MACHINE B: Brand-new machine (pre-seed only Claude auth state to verify Smart Merge!) ===
    await fs.writeFile(
      path.join(machineBHome, '.claude.json'),
      JSON.stringify({
        oauthAccount: { accountUuid: 'user-b-existing-auth' },
        numStartups: 3,
      }),
      'utf8',
    );

    await gitClone(bareRemote, repoB);
    const unlockedSecrets = await readVaultFile(repoB, 'master-pass-2026');
    await writeLocalSecretsEnv(machineBHome, unlockedSecrets, 'linux');

    const runtimeB = createRuntimeContext({ homeDir: machineBHome, platform: 'linux', env: {} });
    const { harness: harnessB, issues } = await loadCanonicalHarness(repoB);
    expect(issues).toHaveLength(0);

    const secretStoreB = {
      localEnv: await readLocalSecretsEnv(machineBHome),
      vaultSecrets: {},
      processEnv: {},
    };

    const planB = await buildApplyPlan({
      harness: harnessB,
      adapters: getBuiltinAdapters(),
      runtime: runtimeB,
      secretStore: secretStoreB,
    });
    expect(planB.missingSecrets).toHaveLength(0);

    const applyRes = await applyPlan(planB, { homeDir: machineBHome });
    expect(applyRes.blockedByDrift).toHaveLength(0);
    expect(applyRes.backupId).toBeTruthy();

    // Verify Machine B received configs across ALL agents while preserving Claude auth!
    const claudeJsonB = JSON.parse(
      await fs.readFile(path.join(machineBHome, '.claude.json'), 'utf8'),
    );
    expect(claudeJsonB.oauthAccount).toEqual({ accountUuid: 'user-b-existing-auth' });
    expect(claudeJsonB.numStartups).toBe(3);
    expect(claudeJsonB.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe(
      'ghp_machineASecretToken1234567890abcd',
    );
    expect(claudeJsonB.mcpServers.postgres.command).toBe('uvx');

    const agySkillB = await fs.readFile(
      path.join(machineBHome, '.gemini', 'config', 'skills', 'deploy-check', 'SKILL.md'),
      'utf8',
    );
    expect(agySkillB).toContain('Pre-deployment checklist');

    const codexAgentsB = await fs.readFile(path.join(machineBHome, '.codex', 'AGENTS.md'), 'utf8');
    expect(codexAgentsB).toContain('Always run unit tests.');

    const copilotMcpB = JSON.parse(
      await fs.readFile(path.join(machineBHome, '.copilot', 'mcp-config.json'), 'utf8'),
    );
    expect(copilotMcpB.mcpServers.github.type).toBe('stdio');

    // === DRIFT DETECTION TEST ===
    // 1. Agent mutates unmanaged `numStartups` -> NO drift!
    claudeJsonB.numStartups = 999;
    await fs.writeFile(path.join(machineBHome, '.claude.json'), JSON.stringify(claudeJsonB, null, 2));
    const recheckPlan = await buildApplyPlan({
      harness: harnessB,
      adapters: getBuiltinAdapters(),
      runtime: runtimeB,
      secretStore: secretStoreB,
    });
    expect(recheckPlan.summary.drifted).toBe(0);

    // 2. User manually edits managed CLAUDE.md -> drift MUST block non-force apply!
    await fs.writeFile(path.join(machineBHome, '.claude', 'CLAUDE.md'), '# Manual Edit\n', 'utf8');
    const driftPlan = await buildApplyPlan({
      harness: harnessB,
      adapters: getBuiltinAdapters(),
      runtime: runtimeB,
      secretStore: secretStoreB,
    });
    expect(driftPlan.summary.drifted).toBe(1);
    const blocked = await applyPlan(driftPlan, { homeDir: machineBHome, force: false });
    expect(blocked.blockedByDrift).toHaveLength(1);

    // Force apply overrides drift & creates a backup we can rollback
    const forced = await applyPlan(driftPlan, { homeDir: machineBHome, force: true });
    expect(forced.blockedByDrift).toHaveLength(0);
    expect(
      await fs.readFile(path.join(machineBHome, '.claude', 'CLAUDE.md'), 'utf8'),
    ).toContain('Always run unit tests.');

    // Rollback restores '# Manual Edit'
    const rb = await rollbackBackup(machineBHome, forced.backupId!);
    expect(rb.restoredFiles).toBe(1);
    expect(await fs.readFile(path.join(machineBHome, '.claude', 'CLAUDE.md'), 'utf8')).toBe(
      '# Manual Edit\n',
    );

    // === PRUNE TEST: Remove `postgres` MCP server from SSOT & apply -> pruned cleanly without touching `oauthAccount` ===
    const mcpYamlRaw = await fs.readFile(path.join(repoB, 'mcp.yaml'), 'utf8');
    const updatedMcp = mcpYamlRaw.replace(/  postgres:[\s\S]*$/m, '');
    await fs.writeFile(path.join(repoB, 'mcp.yaml'), updatedMcp, 'utf8');

    const { harness: harnessBPruned } = await loadCanonicalHarness(repoB);
    const prunePlan = await buildApplyPlan({
      harness: harnessBPruned,
      adapters: getBuiltinAdapters(),
      runtime: runtimeB,
      secretStore: secretStoreB,
    });
    await applyPlan(prunePlan, { homeDir: machineBHome, force: true });

    const claudeJsonAfterPrune = JSON.parse(
      await fs.readFile(path.join(machineBHome, '.claude.json'), 'utf8'),
    );
    expect(claudeJsonAfterPrune.mcpServers.postgres).toBeUndefined();
    expect(claudeJsonAfterPrune.mcpServers.github).toBeDefined();
    expect(claudeJsonAfterPrune.oauthAccount).toEqual({ accountUuid: 'user-b-existing-auth' });
  });
});
