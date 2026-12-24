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

describe('vault (AES-256-GCM + Argon2id)', () => {
  it('encrypts and decrypts secrets roundtrip with unique salt and IV', () => {
    const secrets = {
      GITHUB_TOKEN: 'ghp_testSecretValue1234567890abcd',
      OPENAI_API_KEY: 'sk-proj-testSecretValue9876543210',
    };

    const env1 = encryptVault(secrets, 'correct-horse-battery');
    const env2 = encryptVault(secrets, 'correct-horse-battery');

    expect(env1.version).toBe(1);
    expect(env1.cipher).toBe('aes-256-gcm');
    expect(env1.kdf).toBe('argon2id');
    expect(env1.kdfParams).toEqual({
      memory: 65536,
      passes: 3,
      parallelism: 4,
      tagLength: 32,
    });
    expect(env1.salt).not.toBe(env2.salt);
    expect(env1.iv).not.toBe(env2.iv);
    expect(env1.ciphertext).not.toBe(env2.ciphertext);
    expect(JSON.stringify(env1)).not.toContain('ghp_testSecretValue');

    const decrypted = decryptVault(env1, 'correct-horse-battery');
    expect(decrypted).toEqual(secrets);
  });

  it('rejects wrong passphrase, tampered ciphertext, auth tag, and AAD metadata', () => {
    const envelope = encryptVault({ API_KEY: 'super-secret-value' }, 'right-pass');

    expect(() => decryptVault(envelope, 'wrong-pass')).toThrow(/Failed to decrypt vault/i);

    const tamperedCiphertext = {
      ...envelope,
      ciphertext: Buffer.from('corrupted-payload').toString('base64'),
    };
    expect(() => decryptVault(tamperedCiphertext, 'right-pass')).toThrow(/Failed to decrypt vault/i);

    const tamperedTag = {
      ...envelope,
      tag: Buffer.alloc(16, 0).toString('base64'),
    };
    expect(() => decryptVault(tamperedTag, 'right-pass')).toThrow(/Failed to decrypt vault/i);

    const tamperedParams = {
      ...envelope,
      kdfParams: { ...envelope.kdfParams, passes: 2 },
    };
    expect(() => decryptVault(tamperedParams, 'right-pass')).toThrow(/Failed to decrypt vault/i);

    const tamperedSalt = {
      ...envelope,
      salt: Buffer.alloc(16, 7).toString('base64'),
    };
    expect(() => decryptVault(tamperedSalt, 'right-pass')).toThrow(/Failed to decrypt vault/i);
  });

  it('rejects legacy scrypt vault envelopes with a clear migration error', () => {
    const legacyEnvelope = {
      version: 1,
      kdf: 'scrypt',
      kdfParams: { N: 16384, r: 8, p: 1, keyLen: 32 },
      cipher: 'aes-256-gcm',
      salt: Buffer.alloc(16, 1).toString('base64'),
      iv: Buffer.alloc(12, 2).toString('base64'),
      tag: Buffer.alloc(16, 3).toString('base64'),
      ciphertext: Buffer.from('legacy').toString('base64'),
      updatedAt: new Date().toISOString(),
    };

    expect(() => decryptVault(legacyEnvelope, 'any-pass')).toThrow(/legacy scrypt/i);
  });

  it('rejects out-of-bounds or invalid Argon2id parameters', () => {
    const envelope = encryptVault({ API_KEY: 'super-secret-value' }, 'right-pass');

    const excessiveMemory = {
      ...envelope,
      kdfParams: { ...envelope.kdfParams, memory: 2 * 1024 * 1024 },
    };
    expect(() => decryptVault(excessiveMemory, 'right-pass')).toThrow();

    const invalidMemoryRatio = {
      ...envelope,
      kdfParams: { memory: 16, passes: 3, parallelism: 4, tagLength: 32 },
    };
    expect(() => decryptVault(invalidMemoryRatio, 'right-pass')).toThrow(/at least 8 \* parallelism/i);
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
