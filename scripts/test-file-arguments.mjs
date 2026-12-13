import { readdirSync } from 'node:fs';
import path from 'node:path';

const pattern = '*.test.mjs';
export class TestSelectionError extends Error {}

export function expandTestFiles(args) {
  return args.flatMap((value, index) => {
    if (value.startsWith('-') || !value.endsWith(pattern)) return [value];
    const folder = path.dirname(value);
    const prefix = path.basename(value).slice(0, -pattern.length);
    if (folder.includes('*') || prefix.includes('*')) {
      throw new TestSelectionError('Unsupported test file pattern at argument ' + (index + 1));
    }
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      entries = [];
    }
    const files = entries.filter(entry => entry.isFile() && entry.name.startsWith(prefix)
      && entry.name.slice(prefix.length).endsWith('.test.mjs')).map(entry => entry.name).sort();
    if (!files.length) throw new TestSelectionError('No test files matched argument ' + (index + 1));
    return files.map(file => path.join(folder, file));
  });
}
