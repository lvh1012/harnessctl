import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ensureDir, fileExists } from './paths';

export const VAULT_FILE_NAME = 'secrets.enc.json';

const ARGON2_ALGORITHM = 'argon2id' as const;
const ARGON2_MEMORY_KIB = 65536; // 64 MiB (RFC 9106 second recommended option)
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 4;
const KEY_LEN = 32; // 256-bit key for AES-256-GCM
const SALT_LEN = 16;
const IV_LEN = 12;
const AUTH_TAG_LEN = 16;

// Upper bounds to prevent OOM / CPU DoS when parsing untrusted vault envelopes
const MAX_ARGON2_MEMORY_KIB = 1024 * 1024; // 1 GiB
const MAX_ARGON2_PASSES = 100;
const MAX_ARGON2_PARALLELISM = 64;

export const Argon2idParamsSchema = z
  .object({
    memory: z.number().int().min(8).max(MAX_ARGON2_MEMORY_KIB),
    passes: z.number().int().min(1).max(MAX_ARGON2_PASSES),
    parallelism: z.number().int().min(1).max(MAX_ARGON2_PARALLELISM),
    tagLength: z.literal(KEY_LEN),
  })
  .refine((params) => params.memory >= 8 * params.parallelism, {
    message: 'Argon2id memory (KiB) must be at least 8 * parallelism.',
  });

export type Argon2idParams = z.infer<typeof Argon2idParamsSchema>;

export const EncryptedVaultSchema = z.object({
  version: z.literal(1),
  kdf: z.literal(ARGON2_ALGORITHM),
  kdfParams: Argon2idParamsSchema,
  cipher: z.literal('aes-256-gcm'),
  salt: z.string().min(1),
  iv: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string().min(1),
  updatedAt: z.string(),
});

export type EncryptedVaultEnvelope = z.infer<typeof EncryptedVaultSchema>;

interface VaultAadHeader {
  version: 1;
  kdf: typeof ARGON2_ALGORITHM;
  kdfParams: Argon2idParams;
  cipher: 'aes-256-gcm';
  salt: string;
}

function assertArgon2Supported(): void {
  if (typeof crypto.argon2Sync !== 'function') {
    throw new Error(
      'Argon2id requires Node.js >= 24.7.0 with OpenSSL 3.2+ (native crypto.argon2Sync is unavailable in this runtime).',
    );
  }
}

function deriveArgon2idKey(
  passphrase: string,
  salt: Buffer,
  params: Argon2idParams,
): Buffer {
  assertArgon2Supported();
  const message = Buffer.from(passphrase, 'utf8');
  try {
    return crypto.argon2Sync(ARGON2_ALGORITHM, {
      message,
      nonce: salt,
      memory: params.memory,
      passes: params.passes,
      parallelism: params.parallelism,
      tagLength: params.tagLength,
    });
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ERR_CRYPTO_ARGON2_NOT_SUPPORTED'
    ) {
      throw new Error(
        'Argon2id is not supported by the current Node.js OpenSSL build. Use an official Node.js >= 24.7.0 release.',
      );
    }
    throw err;
  } finally {
    message.fill(0);
  }
}

function buildVaultAad(header: VaultAadHeader): Buffer {
  return Buffer.from(
    JSON.stringify({
      version: header.version,
      kdf: header.kdf,
      kdfParams: {
        memory: header.kdfParams.memory,
        passes: header.kdfParams.passes,
        parallelism: header.kdfParams.parallelism,
        tagLength: header.kdfParams.tagLength,
      },
      cipher: header.cipher,
      salt: header.salt,
    }),
    'utf8',
  );
}

export function encryptVault(
  secrets: Record<string, string>,
  passphrase: string,
): EncryptedVaultEnvelope {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('Vault passphrase must be at least 4 characters long.');
  }

  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const kdfParams: Argon2idParams = {
    memory: ARGON2_MEMORY_KIB,
    passes: ARGON2_PASSES,
    parallelism: ARGON2_PARALLELISM,
    tagLength: KEY_LEN,
  };
  const saltBase64 = salt.toString('base64');
  const aad = buildVaultAad({
    version: 1,
    kdf: ARGON2_ALGORITHM,
    kdfParams,
    cipher: 'aes-256-gcm',
    salt: saltBase64,
  });

  const key = deriveArgon2idKey(passphrase, salt, kdfParams);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const plaintext = JSON.stringify(secrets);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();

    return {
      version: 1,
      kdf: ARGON2_ALGORITHM,
      kdfParams,
      cipher: 'aes-256-gcm',
      salt: saltBase64,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
      updatedAt: new Date().toISOString(),
    };
  } finally {
    key.fill(0);
  }
}

export function decryptVault(
  envelopeInput: unknown,
  passphrase: string,
): Record<string, string> {
  if (
    envelopeInput &&
    typeof envelopeInput === 'object' &&
    'kdf' in envelopeInput &&
    (envelopeInput as { kdf?: unknown }).kdf === 'scrypt'
  ) {
    throw new Error(
      'Unsupported legacy scrypt vault format. Re-encrypt your local secrets with Argon2id using `harnessctl secrets vault lock`.',
    );
  }

  const envelope = EncryptedVaultSchema.parse(envelopeInput);
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  if (salt.length < 8 || iv.length !== IV_LEN || tag.length !== AUTH_TAG_LEN) {
    throw new Error('Failed to decrypt vault: invalid passphrase or tampered vault file.');
  }

  const aad = buildVaultAad({
    version: envelope.version,
    kdf: envelope.kdf,
    kdfParams: envelope.kdfParams,
    cipher: envelope.cipher,
    salt: envelope.salt,
  });

  const key = deriveArgon2idKey(passphrase, salt, envelope.kdfParams);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(decrypted);
    return z.record(z.string(), z.string()).parse(parsed);
  } catch {
    throw new Error('Failed to decrypt vault: invalid passphrase or tampered vault file.');
  } finally {
    key.fill(0);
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
