import os from 'node:os';
import { z } from 'zod';

export const PlatformSchema = z.enum(['windows', 'macos', 'linux']);
export type Platform = z.infer<typeof PlatformSchema>;

export function detectPlatform(nodePlatform: NodeJS.Platform = process.platform): Platform {
  if (nodePlatform === 'win32') return 'windows';
  if (nodePlatform === 'darwin') return 'macos';
  return 'linux';
}

export interface RuntimeContext {
  homeDir: string;
  platform: Platform;
  env: Record<string, string | undefined>;
}

export function createRuntimeContext(overrides?: Partial<RuntimeContext>): RuntimeContext {
  return {
    homeDir: overrides?.homeDir ?? os.homedir(),
    platform: overrides?.platform ?? detectPlatform(),
    env: overrides?.env ?? process.env,
  };
}
