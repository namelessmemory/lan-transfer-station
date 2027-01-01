import fsSync from 'node:fs';
import { once } from 'node:events';

const U32_MAX = 0xffffffff;
const UTF8_FLAG = 0x0800;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const FLAGS = UTF8_FLAG | DATA_DESCRIPTOR_FLAG;

// Precomputed CRC-32 lookup table (IEEE 802.3 polynomial)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function updateCrc32(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(mtime) {
  const d = mtime instanceof Date ? mtime : new Date(mtime || Date.now());
  const year = Math.max(1980, d.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { dosDate, dosTime };
}

function deduplicateZipNames(entries) {
  const used = new Set();
  return entries.map((entry) => {
    let name = entry.zipName.replace(/\\/g, '/').replace(/^\/+/, '') || 'file';
    if (!used.has(name)) {
      used.add(name);
      return { ...entry, zipName: name };
    }
    const lastSlash = name.lastIndexOf('/');
    const dir = lastSlash >= 0 ? name.slice(0, lastSlash + 1) : '';
    const base = lastSlash >= 0 ? name.slice(lastSlash + 1) : name;
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    let idx = 1;
    let candidate;
    do {
      candidate = `${dir}${stem} (${idx})${ext}`;
      idx += 1;
    } while (used.has(candidate));
    used.add(candidate);
    return { ...entry, zipName: candidate };
  });
}

async function writeChunk(res, buf) {
  if (res.destroyed) throw new Error('Response stream destroyed');
  if (!res.write(buf)) {
    await once(res, 'drain');
  }
}

/**
 * Streams a zero-compression (Store, Method 0) ZIP archive with UTF-8 names,
 * streaming CRC-32, data descriptors, and ZIP64 support when needed.
 */
export async function streamZipToResponse(res, rawEntries, zipFileName = 'files.zip') {
  const entries = deduplicateZipNames(rawEntries);
  const encodedName = encodeURIComponent(zipFileName);

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="download.zip"; filename*=UTF-8''${encodedName}`
  );
  res.setHeader('Cache-Control', 'no-store');

  let offset = 0n;
  const centralRecords = [];
  let anyZip64 = false;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.zipName, 'utf8');
    const { dosDate, dosTime } = toDosDateTime(entry.mtime);
    const localHeaderOffset = offset;
    const expectedSize = BigInt(entry.size);
    const useZip64Entry = expectedSize >= BigInt(U32_MAX) || localHeaderOffset >= BigInt(U32_MAX);
    if (useZip64Entry) anyZip64 = true;

    const versionNeeded = useZip64Entry ? 45 : 20;

    // Local File Header (30 bytes + name)
    // When using data descriptor, crc/compSize/uncompSize are 0 in local header.
    // For ZIP64 entries, include ZIP64 extra field with zeros to signal 8-byte descriptor.
    const lfhExtra = useZip64Entry ? Buffer.alloc(20) : Buffer.alloc(0);
    if (useZip64Entry) {
      lfhExtra.writeUInt16LE(0x0001, 0); // ZIP64 extra header ID
      lfhExtra.writeUInt16LE(16, 2); // payload size (2 * 8 bytes)
      lfhExtra.writeBigUInt64LE(0n, 4);
      lfhExtra.writeBigUInt64LE(0n, 12);
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(versionNeeded, 4);
    lfh.writeUInt16LE(FLAGS, 6);
    lfh.writeUInt16LE(0, 8); // compression method: 0 (Store)
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(0, 14); // crc32 (in data descriptor)
    lfh.writeUInt32LE(useZip64Entry ? U32_MAX : 0, 18); // comp size
    lfh.writeUInt32LE(useZip64Entry ? U32_MAX : 0, 22); // uncomp size
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);

    await writeChunk(res, lfh);
    await writeChunk(res, nameBuf);
    if (lfhExtra.length > 0) await writeChunk(res, lfhExtra);
    offset += BigInt(lfh.length + nameBuf.length + lfhExtra.length);

    // Stream raw file bytes with 2 MB buffer while calculating CRC-32
    let crc = 0;
    let bytesWritten = 0n;
    const readStream = fsSync.createReadStream(entry.absPath, {
      highWaterMark: 2 * 1024 * 1024,
    });
    try {
      for await (const chunk of readStream) {
        crc = updateCrc32(crc, chunk);
        bytesWritten += BigInt(chunk.length);
        await writeChunk(res, chunk);
      }
    } finally {
      readStream.destroy();
    }
    offset += bytesWritten;

    // Data Descriptor (signature + crc32 + sizes)
    if (useZip64Entry) {
      const dd = Buffer.alloc(24);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeBigUInt64LE(bytesWritten, 8);
      dd.writeBigUInt64LE(bytesWritten, 16);
      await writeChunk(res, dd);
      offset += BigInt(dd.length);
    } else {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeUInt32LE(Number(bytesWritten), 8);
      dd.writeUInt32LE(Number(bytesWritten), 12);
      await writeChunk(res, dd);
      offset += BigInt(dd.length);
    }

    centralRecords.push({
      nameBuf,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      size: bytesWritten,
      localHeaderOffset,
      useZip64Entry,
    });
  }

  const cdStartOffset = offset;
  let cdSize = 0n;

  for (const rec of centralRecords) {
    const needUncomp64 = rec.size >= BigInt(U32_MAX);
    const needOffset64 = rec.localHeaderOffset >= BigInt(U32_MAX);
    const needCdZip64 = rec.useZip64Entry || needUncomp64 || needOffset64;
    if (needCdZip64) anyZip64 = true;

    let extraFields = Buffer.alloc(0);
    if (needCdZip64) {
      const parts = [];
      if (needUncomp64) {
        const b = Buffer.alloc(16);
        b.writeBigUInt64LE(rec.size, 0); // uncompressed size
        b.writeBigUInt64LE(rec.size, 8); // compressed size
        parts.push(b);
      }
      if (needOffset64) {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(rec.localHeaderOffset, 0);
        parts.push(b);
      }
      if (parts.length > 0) {
        const payload = Buffer.concat(parts);
        const hdr = Buffer.alloc(4);
        hdr.writeUInt16LE(0x0001, 0);
        hdr.writeUInt16LE(payload.length, 2);
        extraFields = Buffer.concat([hdr, payload]);
      }
    }

    const versionNeeded = needCdZip64 ? 45 : 20;
    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0); // signature
    cdfh.writeUInt16LE(versionNeeded, 4); // version made by
    cdfh.writeUInt16LE(versionNeeded, 6); // version needed
    cdfh.writeUInt16LE(FLAGS, 8);
    cdfh.writeUInt16LE(0, 10); // method: Store
    cdfh.writeUInt16LE(rec.dosTime, 12);
    cdfh.writeUInt16LE(rec.dosDate, 14);
    cdfh.writeUInt32LE(rec.crc, 16);
    cdfh.writeUInt32LE(needUncomp64 ? U32_MAX : Number(rec.size), 20);
    cdfh.writeUInt32LE(needUncomp64 ? U32_MAX : Number(rec.size), 24);
    cdfh.writeUInt16LE(rec.nameBuf.length, 28);
    cdfh.writeUInt16LE(extraFields.length, 30);
    cdfh.writeUInt16LE(0, 32); // comment len
    cdfh.writeUInt16LE(0, 34); // disk number start
    cdfh.writeUInt16LE(0, 36); // internal file attrs
    cdfh.writeUInt32LE(0, 38); // external file attrs
    cdfh.writeUInt32LE(
      needOffset64 ? U32_MAX : Number(rec.localHeaderOffset),
      42
    );

    await writeChunk(res, cdfh);
    await writeChunk(res, rec.nameBuf);
    if (extraFields.length > 0) await writeChunk(res, extraFields);
    cdSize += BigInt(cdfh.length + rec.nameBuf.length + extraFields.length);
  }

  const totalEntries = BigInt(centralRecords.length);
  const needZip64Eocd =
    anyZip64 ||
    totalEntries >= 0xffffn ||
    cdSize >= BigInt(U32_MAX) ||
    cdStartOffset >= BigInt(U32_MAX);

  if (needZip64Eocd) {
    const zip64EocdOffset = cdStartOffset + cdSize;
    const z64eocd = Buffer.alloc(56);
    z64eocd.writeUInt32LE(0x06064b50, 0);
    z64eocd.writeBigUInt64LE(44n, 4); // size of remaining record
    z64eocd.writeUInt16LE(45, 12); // version made by
    z64eocd.writeUInt16LE(45, 14); // version needed
    z64eocd.writeUInt32LE(0, 16); // disk number
    z64eocd.writeUInt32LE(0, 20); // disk with CD
    z64eocd.writeBigUInt64LE(totalEntries, 24);
    z64eocd.writeBigUInt64LE(totalEntries, 32);
    z64eocd.writeBigUInt64LE(cdSize, 40);
    z64eocd.writeBigUInt64LE(cdStartOffset, 48);
    await writeChunk(res, z64eocd);

    const z64loc = Buffer.alloc(20);
    z64loc.writeUInt32LE(0x07064b50, 0);
    z64loc.writeUInt32LE(0, 4); // disk with z64 eocd
    z64loc.writeBigUInt64LE(zip64EocdOffset, 8);
    z64loc.writeUInt32LE(1, 16); // total disks
    await writeChunk(res, z64loc);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(totalEntries >= 0xffffn ? 0xffff : Number(totalEntries), 8);
  eocd.writeUInt16LE(totalEntries >= 0xffffn ? 0xffff : Number(totalEntries), 10);
  eocd.writeUInt32LE(cdSize >= BigInt(U32_MAX) ? U32_MAX : Number(cdSize), 12);
  eocd.writeUInt32LE(cdStartOffset >= BigInt(U32_MAX) ? U32_MAX : Number(cdStartOffset), 16);
  eocd.writeUInt16LE(0, 20); // comment len
  await writeChunk(res, eocd);

  res.end();
}
