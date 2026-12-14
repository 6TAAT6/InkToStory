import { deflateRawSync } from 'node:zlib';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

/** 保留扩展名和重名序号，按 UTF-8 字节数截断，避免截断中文或代理对。 */
export function safeExportFileName(raw: string, suffix = ''): string {
  const cleaned = raw.normalize('NFC').replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/gu, '');
  const extension = cleaned.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? '';
  const stem = cleaned.slice(0, cleaned.length - extension.length);
  let budget = 240 - Buffer.byteLength(extension + suffix);
  let name = '';
  for (const point of stem) {
    budget -= Buffer.byteLength(point);
    if (budget < 0) break;
    name += point;
  }
  return (name.replace(/[.\s]+$/u, '') || '未命名') + suffix + extension;
}

export function buildZipBuffer(entries: Array<{ name: string; data: Buffer | string }>): Buffer {
  if (entries.length > 65535) throw new RangeError('文件数量超过标准 ZIP 上限');
  const names = new Set<string>();
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const entry of entries) {
    let name = safeExportFileName(entry.name);
    for (let n = 2; names.has(name.toLowerCase()); n++) {
      name = safeExportFileName(entry.name, '(' + n + ')');
    }
    names.add(name.toLowerCase());
    const fileName = Buffer.from(name);
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data) : entry.data;
    const compressed = deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0x21, 12); // DOS 日期从 1980 年 1 月 1 日开始
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(fileName.length, 26);
    local.push(header, fileName, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    directory.push(central, fileName);
    directorySize += central.length + fileName.length;
    offset += header.length + fileName.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}
