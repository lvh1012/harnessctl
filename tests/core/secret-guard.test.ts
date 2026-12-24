import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  scanRepoForSecrets,
  scanTextForSecrets,
  scrubObjectSecrets,
} from '../../src/core/secret-guard';
import { writeVaultFile } from '../../src/core/vault';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('secret-guard', () => {
  it('detects known provider tokens and bearer headers', () => {
    const sample = [
      'GITHUB_TOKEN="ghp_1234567890abcdefghij1234567890abcd"',
      'ANTHROPIC="sk-ant-api03-abcdefghijklmnopqrstuvwx123456"',
      'Authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123def456"',
      'GOOGLE_KEY="AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"',
    ].join('\n');

    const findings = scanTextForSecrets(sample, 'mcp.yaml');
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(findings.map((f) => f.rule)).toEqual(
      expect.arrayContaining(['github-token', 'anthropic-key', 'bearer-token', 'google-api-key']),
    );
  });

  it('does not flag canonical placeholders or safe values', () => {
    const safe = [
      'servers:',
      '  github:',
      '    env:',
      '      GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}"',
      '      HOME_DIR: "${env:HOME}"',
      '    headers:',
      '      Authorization: "Bearer ${secret:API_TOKEN}"',
      '      X-Example: "your_key_here"',
    ].join('\n');

    const findings = scanTextForSecrets(safe, 'mcp.yaml');
    expect(findings).toHaveLength(0);
  });

  it('scrubs secrets recursively from imported objects and leaves zero findings', () => {
    const rawMcp = {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: {
        GITHUB_TOKEN: 'ghp_1234567890abcdefghij1234567890abcd',
        LOG_LEVEL: 'info',
      },
      headers: {
        Authorization: 'Bearer live_secret_token_9876543210abcdef',
      },
    };

    const res = scrubObjectSecrets(rawMcp, ['MCP', 'github']);

    expect(res.scrubbed.env.GITHUB_TOKEN).toBe('${secret:MCP_GITHUB_ENV_GITHUB_TOKEN}');
    expect(res.scrubbed.env.LOG_LEVEL).toBe('info');
    expect(res.scrubbed.headers.Authorization).toBe('Bearer ${secret:MCP_GITHUB_HEADERS_AUTHORIZATION}');
    expect(res.extractedSecrets).toEqual({
      MCP_GITHUB_ENV_GITHUB_TOKEN: 'ghp_1234567890abcdefghij1234567890abcd',
      MCP_GITHUB_HEADERS_AUTHORIZATION: 'live_secret_token_9876543210abcdef',
    });

    const postScan = scanTextForSecrets(JSON.stringify(res.scrubbed, null, 2), 'mcp.yaml');
    expect(postScan).toHaveLength(0);
  });

  it('skips encrypted vault secrets.enc.json when scanning a repo', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-scan-'));
    tempDirs.push(repoDir);

    await writeVaultFile(
      repoDir,
      { GITHUB_TOKEN: 'ghp_1234567890abcdefghij1234567890abcd' },
      'my-passphrase',
    );
    await fs.writeFile(
      path.join(repoDir, 'mcp.yaml'),
      'servers:\n  github:\n    env:\n      TOKEN: "${secret:GITHUB_TOKEN}"\n',
      'utf8',
    );

    const findings = await scanRepoForSecrets(repoDir);
    expect(findings).toHaveLength(0);
  });
});
