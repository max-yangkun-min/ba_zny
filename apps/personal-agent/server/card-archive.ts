import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { CARD_LAYOUTS, cardDefinition, type CardDefinition } from '../shared/cards.js';

export const CARD_ARCHIVE_META_FILE = 'meta.json';
export const CARD_ARCHIVE_DATA_FILE = 'card.json';
export const CARD_ARCHIVE_TEMPLATE_FILE = 'template.html';

export const cardArchiveMetaSchema = z.object({
  format: z.literal('pa-card'),
  version: z.literal(1),
  name: z.string().trim().min(1).max(120),
  layout: z.enum(CARD_LAYOUTS),
  source: z.enum(['user', 'market']).optional(),
  exportedAt: z.string().min(1),
});

export type CardArchiveMeta = z.infer<typeof cardArchiveMetaSchema>;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function createZip(entries: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, compressed);
    centrals.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

export function readZip(buffer: Buffer): Map<string, Buffer> {
  const MAX_ENTRIES = 32;
  const MAX_TOTAL_BYTES = 512 * 1024;
  if (buffer.length < 22) throw new Error('无效的压缩包');
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 压缩包');

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  if (totalEntries > MAX_ENTRIES) throw new Error('压缩包文件数量超过上限');
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  const files = new Map<string, Buffer>();
  let cursor = centralOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('压缩包目录损坏');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (name.includes('..') || name.startsWith('/')) throw new Error('压缩包包含非法路径');
    if (uncompressedSize > MAX_TOTAL_BYTES || totalUncompressed + uncompressedSize > MAX_TOTAL_BYTES) {
      throw new Error('压缩包内容过大，超过允许上限');
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('压缩包文件头损坏');
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    let content: Buffer;
    if (method === 0) content = Buffer.from(raw);
    else if (method === 8) content = inflateRawSync(raw, { maxOutputLength: MAX_TOTAL_BYTES - totalUncompressed });
    else throw new Error(`不支持的压缩方式: ${method}`);
    totalUncompressed += content.length;
    if (totalUncompressed > MAX_TOTAL_BYTES) throw new Error('压缩包内容过大，超过允许上限');
    files.set(name, content);
  }
  return files;
}

export function packCardArchive(definition: CardDefinition, source: 'user' | 'market'): Buffer {
  const meta: CardArchiveMeta = {
    format: 'pa-card',
    version: 1,
    name: definition.name,
    layout: definition.layout,
    source,
    exportedAt: new Date().toISOString(),
  };
  const { template, ...jsonDef } = definition;
  const entries = [
    { name: CARD_ARCHIVE_META_FILE, data: Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, 'utf8') },
    { name: CARD_ARCHIVE_DATA_FILE, data: Buffer.from(`${JSON.stringify(jsonDef, null, 2)}\n`, 'utf8') },
  ];
  if (template) {
    entries.push({ name: CARD_ARCHIVE_TEMPLATE_FILE, data: Buffer.from(`${template.trim()}\n`, 'utf8') });
  }
  return createZip(entries);
}

export function unpackCardArchive(buffer: Buffer): { meta: CardArchiveMeta; definition: CardDefinition } {
  const files = readZip(buffer);
  const metaRaw = files.get(CARD_ARCHIVE_META_FILE);
  if (!metaRaw) throw new Error('压缩包缺少 meta.json，无法导入');
  let metaJson: unknown;
  try { metaJson = JSON.parse(metaRaw.toString('utf8')); } catch { throw new Error('meta.json 格式错误，无法导入'); }
  const metaParsed = cardArchiveMetaSchema.safeParse(metaJson);
  if (!metaParsed.success) throw new Error('meta.json 校验失败，无法导入');

  const cardRaw = files.get(CARD_ARCHIVE_DATA_FILE);
  if (!cardRaw) throw new Error('压缩包缺少 card.json，无法导入');
  let cardJson: unknown;
  try { cardJson = JSON.parse(cardRaw.toString('utf8')); } catch { throw new Error('card.json 格式错误，无法导入'); }
  const templateRaw = files.get(CARD_ARCHIVE_TEMPLATE_FILE);
  if (templateRaw && cardJson && typeof cardJson === 'object' && !Array.isArray(cardJson)) {
    (cardJson as Record<string, unknown>).template = templateRaw.toString('utf8').trim();
  }
  const definitionParsed = cardDefinition.safeParse(cardJson);
  if (!definitionParsed.success) throw new Error('卡片定义不符合规范，无法导入');
  return { meta: metaParsed.data, definition: definitionParsed.data };
}
