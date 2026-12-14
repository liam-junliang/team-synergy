import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

// This key is independent of the database. Losing it must not silently replace an
// existing gateway credential or cause a request to use a deployment credential.
async function masterKey(create: boolean) {
  const path = process.env.TSP_MEMORY_SECRET_KEY_FILE || join(homedir(), '.team-synergy', 'memory-model.key');
  if (!isAbsolute(path)) throw Error('Invalid private key path');
  let key;
  try {
    key = await readFile(path);
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
    }
    key = await readFile(path);
  }
  if (key.length !== 32) throw Error('Invalid private key');
  return key;
}

export async function sealModelKey(baseUrl: string, key: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await masterKey(true), iv);
  cipher.setAAD(Buffer.from(baseUrl));
  const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export async function openModelKey(baseUrl: string, sealed: string) {
  if (!sealed.startsWith('v1:')) throw Error('Invalid stored credential');
  const bytes = Buffer.from(sealed.slice(3), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', await masterKey(false), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(baseUrl));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}
