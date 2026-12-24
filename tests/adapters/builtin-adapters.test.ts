import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as TOML from 'smol-toml';
import { afterEach, describe, expect, it } from 'vitest';
import { getBuiltinAdapters } from '../../src/adapters/registry';
import { loadCanonicalHarness, scaffoldSsotRepo } from '../../src/core/loader';
import { buildApplyPlan } from '../../src/core/planner';
import { applyPlan } from '../../src/core/applier';
import { createRuntimeContext } from '../../src/types/os';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function createSampleSsotRepo(): Promise<string> {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-repo-'));
  tempDirs.push(repoDir);
  await scaffoldSsotRepo(repoDir);

  // Add a glob rule + oversized rule check test later
  await fs.writeFile(
    path.join(repoDir, 'rules', '10-typescript.md'),
    `---\ntitle: TypeScript Rules\ntrigger: glob\nglobs:\n  - "**/*.ts"\n  - "**/*.tsx"\ndescription: Strict TS guidelines\norder: 10\n---\n\nAlways enable strict mode and avoid \`any\`.\n`,
    'utf8',
  );

  // Add a skill with scripts/
  const skillDir = path.join(repoDir, 'skills', 'code-review');
  await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true });
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: code-review\ndescription: Structured code review checklist.\n---\n\n# Code Review\n\nCheck security, tests, and clarity.\n`,
    'utf8',
  );
  await fs.writeFile(path.join(skillDir, 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n', 'utf8');

  // Add a slash command
  await fs.writeFile(
    path.join(repoDir, 'commands', 'fix-issue.md'),
    `---\ndescription: Investigate and fix an issue\nargumentHint: "<issue-number>"\n---\n\nFix issue $ARGUMENTS with tests.\n`,
    'utf8',
  );

  // Add a subagent
  await fs.writeFile(
    path.join(repoDir, 'subagents', 'reviewer.md'),
    `---\ndescription: Security and architecture reviewer\ntools:\n  - read\n  - shell\nmodel: sonnet\n---\n\nReview changes strictly for bugs and vulnerabilities.\n`,
    'utf8',
  );

  // Add MCP servers (stdio npx, Streamable HTTP w/ secret, and legacy SSE)
  await fs.writeFile(
    path.join(repoDir, 'mcp.yaml'),
    `servers:
  github:
    transport: stdio
    command: npx
    args:
      - "-y"
      - "@modelcontextprotocol/server-github"
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: "\${secret:GITHUB_TOKEN}"
  context7:
    transport: http
    url: "https://mcp.context7.com/mcp"
    bearerTokenSecret: CONTEXT7_KEY
  legacy_sse:
    transport: sse
    url: "https://legacy.example.com/sse"
`,
    'utf8',
  );

  // Add hooks
  await fs.writeFile(
    path.join(repoDir, 'hooks.yaml'),
    `hooks:
  - id: audit-shell
    enabled: true
    event: PreToolUse
    matcher: shell
    command: "echo audit"
    timeout: 15
  - id: pre-prompt
    enabled: true
    event: PreInvocation
    command: "echo prompt"
`,
    'utf8',
  );

  // Add agent-specific overrides
  await fs.writeFile(
    path.join(repoDir, 'overrides', 'claude-code.yaml'),
    `model: claude-sonnet-4-6\n`,
    'utf8',
  );
  await fs.writeFile(
    path.join(repoDir, 'overrides', 'codex.yaml'),
    `approval_policy: on-request\nsandbox_mode: workspace-write\n`,
    'utf8',
  );
  await fs.writeFile(
    path.join(repoDir, 'overrides', 'copilot.yaml'),
    `theme: dark\n`,
    'utf8',
  );

  return repoDir;
}

describe('built-in adapters compilation across all 6 targets', () => {
  it('compiles all canonical constructs accurately for Windows and Linux', async () => {
    const repoDir = await createSampleSsotRepo();
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-home-win-'));
    tempDirs.push(homeDir);

    const { harness, issues } = await loadCanonicalHarness(repoDir);
    expect(issues).toHaveLength(0);

    const runtime = createRuntimeContext({ homeDir, platform: 'windows', env: {} });
    const secretStore = {
      localEnv: {
        GITHUB_TOKEN: 'ghp_secretTokenValue1234567890abcd',
        CONTEXT7_KEY: 'ctx7_secretKeyValue9876543210abcd',
      },
      vaultSecrets: {},
      processEnv: {},
    };

    const plan = await buildApplyPlan({
      harness,
      adapters: getBuiltinAdapters(),
      runtime,
      secretStore,
    });

    expect(plan.missingSecrets).toHaveLength(0);

    // Ensure diffs never expose plaintext secret values!
    for (const op of plan.operations) {
      if (op.diff) {
        expect(op.diff).not.toContain('ghp_secretTokenValue1234567890abcd');
        expect(op.diff).not.toContain('ctx7_secretKeyValue9876543210abcd');
      }
    }

    // Verify Antigravity warned and skipped legacy SSE
    expect(
      plan.diagnostics.some(
        (d) => d.adapterId === 'antigravity' && d.severity === 'warning' && d.itemName === 'legacy_sse',
      ),
    ).toBe(true);

    // Apply all to temp HOME
    const applied = await applyPlan(plan, { homeDir });
    expect(applied.blockedByDrift).toHaveLength(0);
    expect(applied.appliedCount).toBeGreaterThan(15);

    // 1. Open standard ~/.agents/
    const agentsMd = await fs.readFile(path.join(homeDir, '.agents', 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('Core Agent Guidelines');
    const agentsSkillScript = await fs.readFile(
      path.join(homeDir, '.agents', 'skills', 'code-review', 'scripts', 'check.sh'),
      'utf8',
    );
    expect(agentsSkillScript).toContain('echo ok');

    // 2. Claude Code: Windows cmd /c npx wrap + settings.json hooks + subagent tool mapping
    const claudeJson = JSON.parse(await fs.readFile(path.join(homeDir, '.claude.json'), 'utf8'));
    expect(claudeJson.mcpServers.github.command).toBe('cmd');
    expect(claudeJson.mcpServers.github.args).toEqual([
      '/c',
      'npx',
      '-y',
      '@modelcontextprotocol/server-github',
    ]);
    expect(claudeJson.mcpServers.context7.headers.Authorization).toBe(
      'Bearer ctx7_secretKeyValue9876543210abcd',
    );

    const claudeSettings = JSON.parse(
      await fs.readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8'),
    );
    expect(claudeSettings.model).toBe('claude-sonnet-4-6');
    expect(claudeSettings.hooks.PreToolUse[0].matcher).toBe('Bash');
    expect(claudeSettings.hooks.UserPromptSubmit).toHaveLength(1);

    const claudeAgent = await fs.readFile(
      path.join(homeDir, '.claude', 'agents', 'reviewer.md'),
      'utf8',
    );
    expect(claudeAgent).toContain('Read, Glob, Grep, Bash');

    // 3. Codex CLI: TOML config with bearer_token_env_var + overrides + prompts
    const codexToml = TOML.parse(
      await fs.readFile(path.join(homeDir, '.codex', 'config.toml'), 'utf8'),
    ) as Record<string, any>;
    expect(codexToml.approval_policy).toBe('on-request');
    expect(codexToml.sandbox_mode).toBe('workspace-write');
    expect(codexToml.mcp_servers.context7.bearer_token_env_var).toBe('CONTEXT7_KEY');
    expect(codexToml.hooks.PreToolUse.handlers[0].matcher).toBe('shell');

    // 4. Antigravity: ~/.gemini/config/ (rules w/ trigger, command->skill, hooks.json, mcp_config without SSE)
    const agyRule = await fs.readFile(
      path.join(homeDir, '.gemini', 'config', 'rules', '10-typescript.md'),
      'utf8',
    );
    expect(agyRule).toContain('trigger: glob');
    expect(agyRule).toContain('**/*.ts, **/*.tsx');

    const agyCmdSkill = await fs.readFile(
      path.join(homeDir, '.gemini', 'config', 'skills', 'cmd-fix-issue', 'SKILL.md'),
      'utf8',
    );
    expect(agyCmdSkill).toContain('name: cmd-fix-issue');
    expect(agyCmdSkill).toContain('what the user asked for');

    const agyMcp = JSON.parse(
      await fs.readFile(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
    );
    expect(agyMcp.mcpServers.github).toBeDefined();
    expect(agyMcp.mcpServers.context7.url).toBe('https://mcp.context7.com/mcp');
    expect(agyMcp.mcpServers.legacy_sse).toBeUndefined();

    const agyHooks = JSON.parse(
      await fs.readFile(path.join(homeDir, '.gemini', 'config', 'hooks.json'), 'utf8'),
    );
    expect(agyHooks['audit-shell'].PreToolUse[0].matcher).toBe('run_command');
    expect(agyHooks['pre-prompt'].PreInvocation[0].command).toBe('echo prompt');

    const agyAgent = await fs.readFile(
      path.join(homeDir, '.gemini', 'config', 'agents', 'reviewer.md'),
      'utf8',
    );
    expect(agyAgent).toContain('subagent: true');
    expect(agyAgent).toContain('run_command');

    // 5. Gemini CLI: ~/.gemini/settings.json (`httpUrl` vs `url`) + TOML command (`{{args}}`)
    const geminiSettings = JSON.parse(
      await fs.readFile(path.join(homeDir, '.gemini', 'settings.json'), 'utf8'),
    );
    expect(geminiSettings.mcpServers.context7.httpUrl).toBe('https://mcp.context7.com/mcp');
    expect(geminiSettings.mcpServers.legacy_sse.url).toBe('https://legacy.example.com/sse');

    const geminiCmd = TOML.parse(
      await fs.readFile(path.join(homeDir, '.gemini', 'commands', 'fix-issue.toml'), 'utf8'),
    ) as Record<string, any>;
    expect(geminiCmd.prompt).toContain('{{args}}');

    // 6. GitHub Copilot CLI: ~/.copilot/mcp-config.json (explicit type) + instructions/*.instructions.md
    const copilotMcp = JSON.parse(
      await fs.readFile(path.join(homeDir, '.copilot', 'mcp-config.json'), 'utf8'),
    );
    expect(copilotMcp.mcpServers.github.type).toBe('stdio');
    expect(copilotMcp.mcpServers.context7.type).toBe('http');

    const copilotScoped = await fs.readFile(
      path.join(homeDir, '.copilot', 'instructions', '10-typescript.instructions.md'),
      'utf8',
    );
    expect(copilotScoped).toContain('applyTo:');

    // Verify Linux does NOT wrap npx in cmd /c
    const linuxHome = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-home-linux-'));
    tempDirs.push(linuxHome);
    const linuxPlan = await buildApplyPlan({
      harness,
      adapters: [getBuiltinAdapters().find((a) => a.id === 'claude-code')!],
      runtime: createRuntimeContext({ homeDir: linuxHome, platform: 'linux', env: {} }),
      secretStore,
    });
    const linuxClaudeOp = linuxPlan.operations.find((o) => o.targetPath.endsWith('.claude.json'));
    const parsedLinux = JSON.parse(linuxClaudeOp!.nextContent!);
    expect(parsedLinux.mcpServers.github.command).toBe('npx');
  });

  it('emits 24 KB size warning for oversized Antigravity rules', async () => {
    const repoDir = await createSampleSsotRepo();
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-home-big-'));
    tempDirs.push(homeDir);

    await fs.writeFile(
      path.join(repoDir, 'rules', '99-huge.md'),
      `---\ntrigger: always_on\n---\n\n${'A'.repeat(25_000)}\n`,
      'utf8',
    );

    const { harness } = await loadCanonicalHarness(repoDir);
    const agy = getBuiltinAdapters().find((a) => a.id === 'antigravity')!;
    const plan = await buildApplyPlan({
      harness,
      adapters: [agy],
      runtime: createRuntimeContext({ homeDir, platform: 'linux', env: {} }),
      secretStore: { localEnv: {}, vaultSecrets: {}, processEnv: {} },
    });

    expect(
      plan.diagnostics.some(
        (d) => d.adapterId === 'antigravity' && d.severity === 'warning' && d.itemName === '99-huge',
      ),
    ).toBe(true);
  });
});
