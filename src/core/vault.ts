import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ensureDir, fileExists } from './paths';

export const VAULT_FILE_NAME = 'secrets.enc.json';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

export const EncryptedVaultSchema = z.object({
  version: z.literal(1),
  kdf: z.literal('scrypt'),
  kdfParams: z.object({
    N: z.number().int(),
    r: z.number().int(),
    p: z.number().int(),
    keyLen: z.number().int(),
  }),
  cipher: z.literal('aes-256-gcm'),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
  updatedAt: z.string(),
});

export type EncryptedVaultEnvelope = z.infer<typeof EncryptedVaultSchema>;

export function encryptVault(
  secrets: Record<string, string>,
  passphrase: string,
): EncryptedVaultEnvelope {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('Vault passphrase must be at least 4 characters long.');
  }

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(secrets);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return {
    version: 1,
    kdf: 'scrypt',
    kdfParams: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keyLen: KEY_LEN },
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

export function decryptVault(
  envelopeInput: unknown,
  passphrase: string,
): Record<string, string> {
  const envelope = EncryptedVaultSchema.parse(envelopeInput);
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  const key = crypto.scryptSync(passphrase, salt, envelope.kdfParams.keyLen, {
    N: envelope.kdfParams.N,
    r: envelope.kdfParams.r,
    p: envelope.kdfParams.p,
  });

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(decrypted);
    return z.record(z.string(), z.string()).parse(parsed);
  } catch {
    throw new Error('Failed to decrypt vault: invalid passphrase or tampered vault file.');
  }
}

export async function writeVaultFile(
  repoPath: string,
  secrets: Record<string, string>,
  passphrase: string,
): Promise<string> {
  const vaultPath = path.join(repoPath, VAULT_FILE_NAME);
  await ensureDir(path.dirname(vaultPath));
  const envelope = encryptVault(secrets, passphrase);
  await fs.writeFile(vaultPath, JSON.stringify(envelope, null, 2) + '\n', 'utf8');
  return vaultPath;
}

export async function readVaultFile(
  repoPath: string,
  passphrase: string,
): Promise<Record<string, string>> {
  const vaultPath = path.join(repoPath, VAULT_FILE_NAME);
  if (!(await fileExists(vaultPath))) {
    throw new Error(`Vault file not found at ${vaultPath}`);
  }
  const raw = await fs.readFile(vaultPath, 'utf8');
  return decryptVault(JSON.parse(raw), passphrase);
}

export async function hasVaultFile(repoPath: string): Promise<boolean> {
  return fileExists(path.join(repoPath, VAULT_FILE_NAME));
}
