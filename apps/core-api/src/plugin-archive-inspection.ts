import { crc32, gunzipSync, inflateRawSync } from 'node:zlib';
import { TextDecoder } from 'node:util';
import { DomainError } from '@team-synergy/domain';
import { maxPluginArtifactBytes, type PluginHost } from '@team-synergy/contracts';

const maxEntries = 2_000;
const maxExpandedBytes = 100 * 1024 * 1024;
const maxManifestBytes = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function invalidArchive(): never {
  throw new DomainError('plugin_invalid', '插件压缩包格式、宿主清单或文件路径无效');
}

function entryPath(raw: string, seen: Set<string>): string {
  const name = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const controlCharacter = Array.from(name).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  if (!name || name.length > 512 || controlCharacter || /[\\:<>|?*]/u.test(name) ||
      name.split('/').some(part => !part || part === '..' || part === '.' || /[ .]$/u.test(part))) invalidArchive();
  const key = name.normalize('NFC').toLowerCase();
  if (seen.has(key)) invalidArchive();
  seen.add(key);
  return name;
}

function zipManifest(bytes: Buffer, host: Exclude<PluginHost, 'dsh'>): unknown {
  const signature = 0x06054b50;
  let end = bytes.length - 22;
  const start = Math.max(0, end - 0xffff);
  for (; end >= start; end--) {
    if (bytes.readUInt32LE(end) === signature && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break;
  }
  if (end < start || bytes.readUInt32LE(end + 4) !== 0) invalidArchive();
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (!count || count > maxEntries || bytes.readUInt16LE(end + 8) !== count ||
      directory + bytes.readUInt32LE(end + 12) !== end) invalidArchive();

  const expected = { codex: '.codex-plugin/plugin.json', claudecode: '.claude-plugin/plugin.json',
    antigravity: '.antigravity-plugin/plugin.json' }[host];
  const ranges: Array<{ start: number; end: number }> = [];
  const seen = new Set<string>();
  let offset = directory;
  let total = 0;
  let manifest: unknown;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) invalidArchive();
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    const mode = bytes.readUInt16LE(offset + 40) & 0xf000;
    const local = bytes.readUInt32LE(offset + 42);
    if (next > end || (flags & 0x41) !== 0 || ![0, 8].includes(method) || bytes.readUInt16LE(offset + 34) !== 0 ||
        (mode !== 0 && mode !== 0x4000 && mode !== 0x8000) || local + 30 > directory ||
        bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags ||
        bytes.readUInt16LE(local + 8) !== method || bytes.readUInt16LE(local + 26) !== nameLength) invalidArchive();

    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const original = utf8.decode(nameBytes);
    const name = entryPath(original, seen);
    const contentStart = local + 30 + nameLength + bytes.readUInt16LE(local + 28);
    const contentEnd = contentStart + compressed;
    total += size;
    if (!bytes.subarray(local + 30, local + 30 + nameLength).equals(nameBytes) ||
        contentEnd > directory || total > maxExpandedBytes || (original.endsWith('/') && size !== 0)) invalidArchive();
    ranges.push({ start: local, end: contentEnd });

    const content = bytes.subarray(contentStart, contentEnd);
    const data = method === 0 ? content : inflateRawSync(content, { maxOutputLength: Math.max(1, size) });
    if (data.length !== size || crc32(data) !== checksum) invalidArchive();
    if (name === expected || name.endsWith('/' + expected) || (host === 'antigravity' && name === 'plugin.json')) {
      if (data.length > maxManifestBytes) invalidArchive();
      const candidate: unknown = JSON.parse(utf8.decode(data));
      if (manifest === undefined) manifest = candidate;
    }
    offset = next;
  }
  ranges.sort((left, right) => left.start - right.start);
  const overlaps = ranges.some((range, index) => {
    const previous = ranges[index - 1];
    return previous !== undefined && range.start < previous.end;
  });
  if (offset !== end || overlaps) invalidArchive();
  return manifest;
}

function tarString(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function tarNumber(bytes: Buffer): number {
  const value = tarString(bytes).trim();
  if (!/^[0-7]+$/u.test(value)) invalidArchive();
  return Number.parseInt(value, 8);
}

function paxPath(entry: Buffer): string | undefined {
  let path: string | undefined;
  for (let offset = 0; offset < entry.length;) {
    const separator = entry.indexOf(32, offset);
    if (separator <= offset || separator - offset > 8) invalidArchive();
    const digits = entry.subarray(offset, separator).toString('ascii');
    if (!/^\d+$/u.test(digits)) invalidArchive();
    const end = offset + Number(digits);
    if (end <= separator + 1 || end > entry.length || entry[end - 1] !== 10) invalidArchive();
    const record = utf8.decode(entry.subarray(separator + 1, end - 1));
    if (record.startsWith('path=')) path = record.slice(5);
    if (record.startsWith('linkpath=') || record.startsWith('size=')) invalidArchive();
    offset = end;
  }
  return path;
}

function npmManifest(bytes: Buffer): unknown {
  const tar = gunzipSync(bytes, { maxOutputLength: maxExpandedBytes });
  const seen = new Set<string>();
  let nextPath: string | undefined;
  let manifest: unknown;
  let count = 0;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const expectedCheck = tarNumber(header.subarray(148, 156));
    const actualCheck = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (++count > maxEntries || expectedCheck !== actualCheck) invalidArchive();
    const size = tarNumber(header.subarray(124, 136));
    const start = offset + 512;
    const end = start + size;
    offset = start + Math.ceil(size / 512) * 512;
    if (offset > tar.length) invalidArchive();
    const data = tar.subarray(start, end);
    const type = header[156];
    if (type === 120) {
      if (size > maxManifestBytes || nextPath !== undefined) invalidArchive();
      nextPath = paxPath(data);
      continue;
    }
    if (type !== 0 && type !== 48 && type !== 53) invalidArchive();
    if (type === 53 && size !== 0) invalidArchive();
    const prefix = tarString(header.subarray(345, 500));
    const headerPath = tarString(header.subarray(0, 100));
    const name = entryPath(nextPath ?? (prefix ? prefix + '/' + headerPath : headerPath), seen);
    nextPath = undefined;
    if (name === 'package/package.json' && type !== 53) {
      if (size > maxManifestBytes) invalidArchive();
      manifest = JSON.parse(utf8.decode(data)) as unknown;
    }
  }
  if (nextPath !== undefined || tar.length - offset < 1024 || tar.subarray(offset).some(byte => byte !== 0)) invalidArchive();
  return manifest;
}

export function inspectPluginArchive(host: PluginHost, filename: string, bytes: Buffer): void {
  const suffix = host === 'dsh' ? '.tgz' : '.zip';
  if (!/^[a-z\d][a-z\d._-]{0,143}$/iu.test(filename) || !filename.toLowerCase().endsWith(suffix) || !bytes.length ||
      bytes.length > maxPluginArtifactBytes) invalidArchive();
  try {
    const manifest = (host === 'dsh' ? npmManifest(bytes) : zipManifest(bytes, host)) as {
      name?: unknown; dsh?: { bundle?: unknown };
    } | null;
    if (typeof manifest?.name !== 'string' || !manifest.name.trim() ||
        (host === 'dsh' && (!manifest.dsh?.bundle ||
          (typeof manifest.dsh.bundle !== 'object' && typeof manifest.dsh.bundle !== 'string')))) invalidArchive();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    invalidArchive();
  }
}
