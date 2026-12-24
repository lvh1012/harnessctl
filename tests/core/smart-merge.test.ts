import * as TOML from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  computeSmartMerge,
  fromJsonPointer,
  toJsonPointer,
} from '../../src/core/smart-merge';

describe('smart-merge', () => {
  it('encodes and decodes JSON pointers containing dots and slashes', () => {
    const ptr = toJsonPointer(['mcpServers', 'io.github/server~1']);
    expect(fromJsonPointer(ptr)).toEqual(['mcpServers', 'io.github/server~1']);
  });

  it('merges managed JSON keys while preserving unmanaged agent runtime state & pruning removed keys', () => {
    const existingClaudeJson = JSON.stringify(
      {
        numStartups: 42,
        oauthAccount: { emailAddress: 'user@example.com' },
        mcpServers: {
          manualLocal: { command: 'node', args: ['manual.js'] },
          github: { command: 'npx', args: ['-y', '@old/github'] },
          context7: { url: 'https://mcp.context7.com/mcp' },
        },
      },
      null,
      2,
    );

    const managedPtrGithub = toJsonPointer(['mcpServers', 'github']);
    const managedPtrDot = toJsonPointer(['mcpServers', 'io.example.docs']);
    const prevPtrContext7 = toJsonPointer(['mcpServers', 'context7']);

    const res = computeSmartMerge({
      existingRaw: existingClaudeJson,
      format: 'json',
      managedPaths: {
        [managedPtrGithub]: { command: 'npx', args: ['-y', '@new/github'] },
        [managedPtrDot]: { url: 'https://docs.example.io/mcp' },
      },
      previousManagedPointers: [managedPtrGithub, prevPtrContext7],
    });

    const merged = JSON.parse(res.nextContent);
    // Preserved unmanaged runtime fields & manually added server
    expect(merged.numStartups).toBe(42);
    expect(merged.oauthAccount).toEqual({ emailAddress: 'user@example.com' });
    expect(merged.mcpServers.manualLocal).toEqual({ command: 'node', args: ['manual.js'] });
    // Updated managed server & added dotted server name without splitting on dots
    expect(merged.mcpServers.github).toEqual({ command: 'npx', args: ['-y', '@new/github'] });
    expect(merged.mcpServers['io.example.docs']).toEqual({ url: 'https://docs.example.io/mcp' });
    // Pruned removed managed server
    expect(merged.mcpServers.context7).toBeUndefined();
    expect(res.prunedPointers).toEqual([prevPtrContext7]);
  });

  it('ignores unmanaged runtime mutations for managedSha256 drift detection', () => {
    const ptr = toJsonPointer(['mcpServers', 'github']);
    const first = computeSmartMerge({
      existingRaw: JSON.stringify({ numStartups: 1 }),
      format: 'json',
      managedPaths: { [ptr]: { command: 'npx', args: ['-y', 'gh-mcp'] } },
      previousManagedPointers: [],
    });

    // Agent updates its own runtime counter `numStartups: 99`, managed section untouched
    const mutatedByAgent = JSON.parse(first.nextContent);
    mutatedByAgent.numStartups = 99;

    const second = computeSmartMerge({
      existingRaw: JSON.stringify(mutatedByAgent, null, 2),
      format: 'json',
      managedPaths: { [ptr]: { command: 'npx', args: ['-y', 'gh-mcp'] } },
      previousManagedPointers: first.nextManagedPointers,
    });

    // No drift on managed slice!
    expect(second.currentManagedSha256).toBe(first.nextManagedSha256);

    // Now user manually tampers with the managed server
    mutatedByAgent.mcpServers.github.args = ['-y', 'tampered-pkg'];
    const third = computeSmartMerge({
      existingRaw: JSON.stringify(mutatedByAgent, null, 2),
      format: 'json',
      managedPaths: { [ptr]: { command: 'npx', args: ['-y', 'gh-mcp'] } },
      previousManagedPointers: first.nextManagedPointers,
    });

    // Drift detected!
    expect(third.currentManagedSha256).not.toBe(first.nextManagedSha256);
  });

  it('preserves comments in JSONC files', () => {
    const existing = `{\n  // Keep this user comment\n  "theme": "dark"\n}\n`;
    const res = computeSmartMerge({
      existingRaw: existing,
      format: 'jsonc',
      managedPaths: {
        [toJsonPointer(['autoApprove'])]: false,
      },
      previousManagedPointers: [],
    });

    expect(res.nextContent).toContain('// Keep this user comment');
    expect(res.nextContent).toContain('"theme": "dark"');
    expect(res.nextContent).toContain('"autoApprove": false');
  });

  it('smart-merges and prunes TOML configs cleanly', () => {
    const existingToml = `
model = "gpt-5"
approval_policy = "on-request"

[mcp_servers.manual_srv]
command = "python"

[mcp_servers.old_managed]
command = "old"
`;
    const res = computeSmartMerge({
      existingRaw: existingToml,
      format: 'toml',
      managedPaths: {
        [toJsonPointer(['mcp_servers', 'new_managed'])]: {
          url: 'https://mcp.example.com/mcp',
          bearer_token_env_var: 'MY_TOKEN',
        },
      },
      previousManagedPointers: [toJsonPointer(['mcp_servers', 'old_managed'])],
    });

    const parsed = TOML.parse(res.nextContent) as Record<string, any>;
    expect(parsed.model).toBe('gpt-5');
    expect(parsed.approval_policy).toBe('on-request');
    expect(parsed.mcp_servers.manual_srv).toEqual({ command: 'python' });
    expect(parsed.mcp_servers.old_managed).toBeUndefined();
    expect(parsed.mcp_servers.new_managed).toEqual({
      url: 'https://mcp.example.com/mcp',
      bearer_token_env_var: 'MY_TOKEN',
    });
  });
});
