import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptVault,
  encryptVault,
  hasVaultFile,
  readVaultFile,
  writeVaultFile,
} from '../../src/core/vault';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('vault (AES-256-GCM + scrypt)', () => {
  it('encrypts and decrypts secrets roundtrip with unique salt and IV', () => {
    const secrets = {
      GITHUB_TOKEN: 'ghp_testSecretValue1234567890abcd',
      OPENAI_API_KEY: 'sk-proj-testSecretValue9876543210',
    };

    const env1 = encryptVault(secrets, 'correct-horse-battery');
    const env2 = encryptVault(secrets, 'correct-horse-battery');

    expect(env1.cipher).toBe('aes-256-gcm');
    expect(env1.kdf).toBe('scrypt');
    expect(env1.salt).not.toBe(env2.salt);
    expect(env1.iv).not.toBe(env2.iv);
    expect(env1.ciphertext).not.toBe(env2.ciphertext);
    expect(JSON.stringify(env1)).not.toContain('ghp_testSecretValue');

    const decrypted = decryptVault(env1, 'correct-horse-battery');
    expect(decrypted).toEqual(secrets);
  });

  it('rejects wrong passphrase and tampered ciphertext', () => {
    const envelope = encryptVault({ API_KEY: 'super-secret-value' }, 'right-pass');

    expect(() => decryptVault(envelope, 'wrong-pass')).toThrow(/Failed to decrypt vault/i);

    const tampered = {
      ...envelope,
      ciphertext: Buffer.from('corrupted-payload').toString('base64'),
    };
    expect(() => decryptVault(tampered, 'right-pass')).toThrow(/Failed to decrypt vault/i);
  });

  it('rejects too-short passphrases', () => {
    expect(() => encryptVault({ A: '1' }, '123')).toThrow(/at least 4 characters/i);
  });

  it('persists and reads secrets.enc.json in a repo directory', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harnessctl-vault-'));
    tempDirs.push(repoDir);

    expect(await hasVaultFile(repoDir)).toBe(false);
    await writeVaultFile(repoDir, { CONTEXT7_API_KEY: 'ctx7_key_abcdef123456' }, 'vault-pass');
    expect(await hasVaultFile(repoDir)).toBe(true);

    const loaded = await readVaultFile(repoDir, 'vault-pass');
    expect(loaded).toEqual({ CONTEXT7_API_KEY: 'ctx7_key_abcdef123456' });
  });
});
