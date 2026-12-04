import { cpSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '../../../packages/persistence/drizzle');
const destination = path.resolve(here, '../dist/migrations');

cpSync(source, destination, { recursive: true });
// An incremental build may still contain SQL numbered by a different branch.
const current = new Set(readdirSync(source));
for (const entry of readdirSync(destination, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith('.sql') && !current.has(entry.name)) {
    unlinkSync(path.join(destination, entry.name));
  }
}
console.log(`migrations copied: ${source} -> ${destination}`);
