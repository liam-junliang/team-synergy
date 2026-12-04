import { crc32, deflateRawSync, gzipSync } from 'node:zlib';

// The input contains regular files only. Stable ordering, permissions and clocks
// keep archive bytes independent of checkout timestamps and the operating system.
export function writeZip(files) {
  const localEntries = [];
  const directoryEntries = [];
  let offset = 0;
  let directorySize = 0;
  for (const { name, data } of files) {
    const pathBytes = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // Version needed.
    common.writeUInt16LE(0x800, 2); // UTF-8 names.
    common.writeUInt16LE(8, 4); // Deflate.
    common.writeUInt16LE(0x21, 8); // DOS date: 1980-01-01.
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(compressed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(pathBytes.length, 22);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    common.copy(local, 4);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(0x314, 4); // Version 2.0, Unix permission attributes.
    common.copy(directory, 6);
    directory.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);

    localEntries.push(local, pathBytes, compressed);
    directoryEntries.push(directory, pathBytes);
    offset += local.length + pathBytes.length + compressed.length;
    directorySize += directory.length + pathBytes.length;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localEntries, ...directoryEntries, end]);
}

function tarHeader(name, size) {
  const header = Buffer.alloc(512);
  const octal = (value, offset, width) =>
    header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');

  let fileName = name;
  if (Buffer.byteLength(name) > 100) {
    const split = name.lastIndexOf('/');
    const prefix = name.slice(0, split);
    fileName = name.slice(split + 1);
    if (Buffer.byteLength(prefix) > 155 || Buffer.byteLength(fileName) > 100) {
      throw new Error('Diagram Design package path does not fit ustar: ' + name);
    }
    header.write(prefix, 345, 155, 'utf8');
  }
  header.write(fileName, 0, 100, 'utf8');
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.fill(32, 148, 156);
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

export function writeNpmTarball(files) {
  const entries = [];
  for (const { name, data } of files) {
    const padding = (512 - data.length % 512) % 512;
    entries.push(tarHeader('package/' + name, data.length), data, Buffer.alloc(padding));
  }
  entries.push(Buffer.alloc(1024));
  const archive = gzipSync(Buffer.concat(entries), { level: 9 });
  // Use the Unix OS byte that zlib writes on the production build host.
  archive[9] = 3;
  return archive;
}
