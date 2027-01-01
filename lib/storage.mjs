import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const VALID_ZONES = ['phone-to-pc', 'pc-to-phone'];
const DATE_FOLDER_RE = /^\d{4}-\d{2}-\d{2}$/;
const UPLOAD_ID_RE = /^[0-9a-f]{24}$/;

const IO_BATCH_BYTES = 2 * 1024 * 1024; // 2 MB vectored write batching
const WRITABLE_HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB elastic buffer for NTFS/SSD latency spikes
const SESSION_IDLE_CLOSE_MS = 5 * 60 * 1000; // Close idle open FileHandle after 5 min inactivity
const STALE_PART_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Keep resumable .part files up to 7 days
const DISK_RESERVE_BYTES = 64 * 1024 * 1024; // Keep at least 64 MB safety margin on disk

const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.dng': 'image/x-adobe-dng',
  '.raw': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.apk': 'application/vnd.android.package-archive',
};

const IMAGE_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.heic', '.heif', '.avif', '.dng',
]);
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.3gp', '.ts']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.flac', '.ogg', '.aac']);

/**
 * In-memory active chunked upload sessions:
 * uploadId -> {
 *   uploadId, storageDir, meta, partPath, metaPath,
 *   fh: FileHandle | null, size: number,
 *   idleTimer: Timeout | null, queue: Promise<any>
 * }
 */
const activeSessions = new Map();

export function getMimeAndKind(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  const mime = MIME_MAP[ext] || 'application/octet-stream';
  let kind = 'other';
  if (IMAGE_EXTS.has(ext)) kind = 'image';
  else if (VIDEO_EXTS.has(ext)) kind = 'video';
  else if (AUDIO_EXTS.has(ext)) kind = 'audio';
  return { mime, kind };
}

export function isValidZone(zone) {
  return VALID_ZONES.includes(zone);
}

export function getLocalDateFolder(date = new Date()) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getZoneRoot(storageDir, zone) {
  if (!isValidZone(zone)) {
    throw new Error(`Invalid zone: ${zone}`);
  }
  return path.resolve(storageDir, zone);
}

export function getUploadsDir(storageDir) {
  return path.resolve(storageDir, '.uploads');
}

export function computeAdaptiveChunkSize(fileSize, baseChunkSize = 4 * 1024 * 1024) {
  const MB = 1024 * 1024;
  if (fileSize > 50 * 1024 * MB) {
    return Math.max(baseChunkSize, 64 * MB); // > 50 GB (e.g. 100 GB+): 64 MB chunks (~1,600 requests for 100 GB)
  }
  if (fileSize > 10 * 1024 * MB) {
    return Math.max(baseChunkSize, 32 * MB); // 10 GB - 50 GB: 32 MB chunks
  }
  if (fileSize > 2 * 1024 * MB) {
    return Math.max(baseChunkSize, 16 * MB); // 2 GB - 10 GB: 16 MB chunks
  }
  if (fileSize > 256 * MB) {
    return Math.max(baseChunkSize, 8 * MB); // 256 MB - 2 GB: 8 MB chunks
  }
  return Math.max(2 * MB, baseChunkSize); // <= 256 MB: 4 MB chunks
}

export async function getFreeDiskBytes(storageDir) {
  try {
    const stat = await fs.statfs(path.resolve(storageDir));
    const free = Number(BigInt(stat.bavail) * BigInt(stat.bsize));
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

async function assertEnoughDiskSpace(storageDir, neededBytes) {
  if (!Number.isFinite(neededBytes) || neededBytes <= 0) return;
  const free = await getFreeDiskBytes(storageDir);
  if (free !== null && free < neededBytes + DISK_RESERVE_BYTES) {
    const freeGB = (free / (1024 * 1024 * 1024)).toFixed(2);
    const needGB = (neededBytes / (1024 * 1024 * 1024)).toFixed(2);
    throw Object.assign(
      new Error(`电脑磁盘空间不足（需要 ${needGB} GB，仅剩 ${freeGB} GB），请先清理空间`),
      { statusCode: 507 }
    );
  }
}

export async function ensureStorageDirs(storageDir) {
  await fs.mkdir(path.resolve(storageDir), { recursive: true });
  await fs.mkdir(getZoneRoot(storageDir, 'phone-to-pc'), { recursive: true });
  await fs.mkdir(getZoneRoot(storageDir, 'pc-to-phone'), { recursive: true });
  await fs.mkdir(getUploadsDir(storageDir), { recursive: true });
}

export async function cleanupStaleUploads(storageDir) {
  const uploadsDir = getUploadsDir(storageDir);
  await fs.mkdir(uploadsDir, { recursive: true });
  const now = Date.now();
  try {
    const entries = await fs.readdir(uploadsDir);
    for (const name of entries) {
      const fullPath = path.join(uploadsDir, name);
      // Clean orphaned single-shot direct-*.part files from interrupted runs
      if (name.startsWith('direct-') && name.endsWith('.part')) {
        await fs.unlink(fullPath).catch(() => {});
        continue;
      }
      if (name.endsWith('.meta.json')) {
        try {
          const stat = await fs.stat(fullPath);
          if (now - stat.mtimeMs > STALE_PART_MAX_AGE_MS) {
            const id = name.slice(0, -'.meta.json'.length);
            await fs.unlink(fullPath).catch(() => {});
            await fs.unlink(path.join(uploadsDir, `${id}.part`)).catch(() => {});
          }
        } catch {
          // ignore
        }
      } else if (name.endsWith('.part')) {
        const id = name.slice(0, -'.part'.length);
        const metaPath = path.join(uploadsDir, `${id}.meta.json`);
        try {
          await fs.access(metaPath);
        } catch {
          await fs.unlink(fullPath).catch(() => {});
        }
      }
    }
  } catch {
    // ignore
  }
}

export function sanitizeFileName(name) {
  if (typeof name !== 'string') return 'file';
  const base = name.replace(/\\/g, '/').split('/').pop() || '';
  let cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  cleaned = cleaned.replace(/^[\s]+/, '').replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'file';
  const stem = path.parse(cleaned).name.toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned.length > 200) {
    const ext = path.extname(cleaned).slice(0, 20);
    const namePart = cleaned.slice(0, 200 - ext.length);
    cleaned = `${namePart}${ext}`;
  }
  return cleaned;
}

function isStrictlyInside(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function resolveSafeZonePath(storageDir, zone, relPath) {
  if (!isValidZone(zone)) {
    throw new Error('无效的分区');
  }
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) {
    throw new Error('无效的文件路径');
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error('非法绝对路径');
  }
  const segments = normalized.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error('非法相对路径');
  }

  const zoneRoot = await fs.realpath(getZoneRoot(storageDir, zone));
  const candidate = path.resolve(zoneRoot, ...segments);
  if (!isStrictlyInside(zoneRoot, candidate)) {
    throw new Error('路径超出允许范围');
  }

  let resolved;
  try {
    resolved = await fs.realpath(candidate);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
    }
    throw err;
  }

  if (!isStrictlyInside(zoneRoot, resolved)) {
    throw new Error('非法符号链接路径');
  }

  return resolved;
}

export async function resolveSafeOpenDir(storageDir, zone, dateFolder) {
  const target = isValidZone(zone)
    ? getZoneRoot(storageDir, zone)
    : path.resolve(storageDir);
  await fs.mkdir(target, { recursive: true });
  const baseReal = await fs.realpath(target);
  if (zone === 'phone-to-pc' && dateFolder && DATE_FOLDER_RE.test(dateFolder)) {
    const sub = path.resolve(baseReal, dateFolder);
    if (isStrictlyInside(baseReal, sub)) {
      try {
        const subReal = await fs.realpath(sub);
        if (isStrictlyInside(baseReal, subReal)) return subReal;
      } catch {
        // Fallback to zone root
      }
    }
  }
  return baseReal;
}

export async function getUniqueFilePath(dir, fileName) {
  await fs.mkdir(dir, { recursive: true });
  const parsed = path.parse(fileName);
  let candidate = path.join(dir, fileName);
  let index = 1;
  while (true) {
    try {
      await fs.access(candidate);
      candidate = path.join(dir, `${parsed.name} (${index})${parsed.ext}`);
      index += 1;
    } catch (err) {
      if (err.code === 'ENOENT') return candidate;
      throw err;
    }
  }
}

function getUploadPaths(storageDir, uploadId) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID_RE.test(uploadId)) {
    throw Object.assign(new Error('无效的上传ID'), { statusCode: 400 });
  }
  const uploadsDir = getUploadsDir(storageDir);
  return {
    partPath: path.join(uploadsDir, `${uploadId}.part`),
    metaPath: path.join(uploadsDir, `${uploadId}.meta.json`),
  };
}

// --- Session Handle Lifecycle & Vectored Disk Streaming ---

function clearSessionIdleTimer(session) {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
}

function armSessionIdleTimer(session) {
  clearSessionIdleTimer(session);
  session.idleTimer = setTimeout(() => {
    session.idleTimer = null;
    runInSessionLock(session, async () => {
      if (session.fh) {
        const handle = session.fh;
        session.fh = null;
        await handle.close().catch(() => {});
      }
    }).catch(() => {});
  }, SESSION_IDLE_CLOSE_MS);
  session.idleTimer.unref?.();
}

async function closeSessionHandle(session, removeFromMap = false) {
  clearSessionIdleTimer(session);
  if (session.fh) {
    const handle = session.fh;
    session.fh = null;
    await handle.close().catch(() => {});
  }
  if (removeFromMap) {
    activeSessions.delete(session.uploadId);
  }
}

export async function closeAllUploadSessions() {
  const sessions = Array.from(activeSessions.values());
  await Promise.all(sessions.map((s) => closeSessionHandle(s, true)));
}

function getOrCreateSessionSlot(storageDir, uploadId) {
  let session = activeSessions.get(uploadId);
  if (!session || session.storageDir !== path.resolve(storageDir)) {
    const { partPath, metaPath } = getUploadPaths(storageDir, uploadId);
    session = {
      uploadId,
      storageDir: path.resolve(storageDir),
      meta: null,
      partPath,
      metaPath,
      fh: null,
      size: 0,
      lastDecile: 0,
      idleTimer: null,
      queue: Promise.resolve(),
    };
    activeSessions.set(uploadId, session);
  }
  return session;
}

function runInSessionLock(session, fn) {
  const next = session.queue.then(fn, fn);
  session.queue = next.catch(() => {});
  return next;
}

async function ensureSessionLoaded(session) {
  if (!session.meta) {
    try {
      const raw = await fs.readFile(session.metaPath, 'utf8');
      session.meta = JSON.parse(raw);
    } catch (err) {
      if (err.code === 'ENOENT') {
        activeSessions.delete(session.uploadId);
        throw Object.assign(new Error('上传任务不存在或已过期'), { statusCode: 404 });
      }
      throw err;
    }
  }
  if (!session.fh) {
    try {
      const stat = await fs.stat(session.partPath);
      session.size = stat.size;
    } catch (err) {
      if (err.code === 'ENOENT') {
        await fs.writeFile(session.partPath, Buffer.alloc(0));
        session.size = 0;
      } else {
        throw err;
      }
    }
  }
}

async function writeVectorsFull(fh, buffers, position) {
  let list = buffers;
  let pos = position;
  let totalRemaining = 0;
  for (const b of list) totalRemaining += b.length;

  while (totalRemaining > 0) {
    const { bytesWritten } = await fh.writev(list, pos);
    if (bytesWritten <= 0) {
      throw new Error('磁盘写入返回 0 字节');
    }
    pos += bytesWritten;
    totalRemaining -= bytesWritten;
    if (totalRemaining === 0) break;

    // Advance past written bytes in rare partial writev case
    let skip = bytesWritten;
    let idx = 0;
    while (idx < list.length && skip >= list[idx].length) {
      skip -= list[idx].length;
      idx += 1;
    }
    list = list.slice(idx);
    if (skip > 0 && list.length > 0) {
      list[0] = list[0].subarray(skip);
    }
  }
}

/**
 * Streams an incoming HTTP request directly into `fh` starting at `startOffset`
 * using 1 MB highWaterMark buffering and zero-copy `fh.writev` vectored writes.
 */
async function streamRequestToFileHandle(reqStream, fh, startOffset, maxAllowedBytes) {
  let writePos = startOffset;
  let received = 0;
  let batch = [];
  let batchBytes = 0;

  const flushBatch = async () => {
    if (batchBytes === 0) return;
    const toWrite = batch;
    const len = batchBytes;
    batch = [];
    batchBytes = 0;
    await writeVectorsFull(fh, toWrite, writePos);
    writePos += len;
  };

  const sink = new Writable({
    highWaterMark: WRITABLE_HIGH_WATER_MARK,
    write(chunk, _enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buf.length;
      if (received > maxAllowedBytes) {
        cb(Object.assign(new Error('上传数据超出文件声明大小'), { statusCode: 400 }));
        return;
      }
      batch.push(buf);
      batchBytes += buf.length;
      if (batchBytes >= IO_BATCH_BYTES) {
        flushBatch().then(() => cb(), cb);
      } else {
        cb();
      }
    },
    final(cb) {
      flushBatch().then(() => cb(), cb);
    },
  });

  try {
    await pipeline(reqStream, sink);
  } catch (err) {
    // Flush any already-buffered valid bytes? Better: writePos reflects exact committed bytes on disk.
    if (
      err.code === 'ECONNRESET' ||
      err.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
      err.message === 'aborted'
    ) {
      const abortErr = Object.assign(new Error('客户端中断上传'), {
        statusCode: 499,
        committedOffset: writePos,
      });
      throw abortErr;
    }
    err.committedOffset = writePos;
    throw err;
  }

  return writePos;
}

async function atomicRenameWithRetry(partPath, finalPath) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await fs.rename(partPath, finalPath);
      return;
    } catch (err) {
      if (err.code === 'EXDEV') {
        await fs.copyFile(partPath, finalPath);
        await fs.unlink(partPath);
        return;
      }
      if ((err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && attempt < 6) {
        await new Promise((r) => setTimeout(r, 120 * attempt));
        continue;
      }
      throw err;
    }
  }
}

export async function initUpload(
  storageDir,
  { zone, fileName, fileSize, lastModified = 0, chunkSize: baseChunkSize }
) {
  if (!isValidZone(zone)) {
    throw Object.assign(new Error('无效的分区'), { statusCode: 400 });
  }
  const cleanName = sanitizeFileName(fileName);
  const sizeNum = Number(fileSize);
  const lmNum = Number(lastModified) || 0;
  if (!Number.isSafeInteger(sizeNum) || sizeNum < 0) {
    throw Object.assign(new Error('无效的文件大小'), { statusCode: 400 });
  }

  const uploadsDir = getUploadsDir(storageDir);
  await fs.mkdir(uploadsDir, { recursive: true });

  const adaptiveChunk = computeAdaptiveChunkSize(sizeNum, baseChunkSize);

  const uploadId = crypto
    .createHash('sha256')
    .update(`${zone}|${cleanName}|${sizeNum}|${lmNum}`)
    .digest('hex')
    .slice(0, 24);

  const session = getOrCreateSessionSlot(storageDir, uploadId);

  return runInSessionLock(session, async () => {
    try {
      const raw = session.meta ? null : await fs.readFile(session.metaPath, 'utf8');
      const existing = session.meta || JSON.parse(raw);
      const stat = session.fh ? await session.fh.stat() : await fs.stat(session.partPath);
      if (
        existing.zone === zone &&
        existing.fileName === cleanName &&
        existing.fileSize === sizeNum &&
        stat.size <= sizeNum
      ) {
        const remainingNeeded = sizeNum - stat.size;
        await assertEnoughDiskSpace(storageDir, remainingNeeded);
        session.meta = existing;
        session.size = stat.size;
        return {
          uploadId,
          uploadedBytes: stat.size,
          chunkSize: existing.chunkSize || adaptiveChunk,
          fileName: cleanName,
        };
      }
    } catch (err) {
      if (err.statusCode === 507) throw err;
      // Otherwise initialize fresh below
    }

    await assertEnoughDiskSpace(storageDir, sizeNum);
    await closeSessionHandle(session, false);

    const meta = {
      uploadId,
      zone,
      fileName: cleanName,
      fileSize: sizeNum,
      lastModified: lmNum,
      chunkSize: adaptiveChunk,
      createdAt: Date.now(),
    };

    await fs.writeFile(session.partPath, Buffer.alloc(0));
    await fs.writeFile(session.metaPath, JSON.stringify(meta), 'utf8');
    session.meta = meta;
    session.size = 0;

    return {
      uploadId,
      uploadedBytes: 0,
      chunkSize: adaptiveChunk,
      fileName: cleanName,
    };
  });
}

export async function writeUploadChunk(storageDir, uploadId, offset, reqStream) {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    reqStream.resume();
    throw Object.assign(new Error('无效的分片偏移量'), { statusCode: 400 });
  }
  const session = getOrCreateSessionSlot(storageDir, uploadId);

  return runInSessionLock(session, async () => {
    clearSessionIdleTimer(session);
    await ensureSessionLoaded(session);

    const currentSize = session.size;
    if (offset !== currentSize) {
      reqStream.resume();
      armSessionIdleTimer(session);
      return { conflict: true, uploadedBytes: currentSize };
    }

    const remaining = session.meta.fileSize - currentSize;
    if (remaining < 0) {
      reqStream.resume();
      throw Object.assign(new Error('临时文件大小异常'), { statusCode: 400 });
    }

    if (!session.fh) {
      session.fh = await fs.open(session.partPath, 'r+');
    }

    try {
      const newSize = await streamRequestToFileHandle(
        reqStream,
        session.fh,
        currentSize,
        remaining
      );
      session.size = newSize;
      if (session.meta.fileSize >= 100 * 1024 * 1024) {
        const decile = Math.min(10, Math.floor((newSize / session.meta.fileSize) * 10));
        if (decile > (session.lastDecile || 0)) {
          session.lastDecile = decile;
          const gotMB = (newSize / 1048576).toFixed(1);
          const totMB = (session.meta.fileSize / 1048576).toFixed(1);
          console.log(`[进度] ${session.meta.fileName} ${decile * 10}% (${gotMB} MB / ${totMB} MB)`);
        }
      }
      armSessionIdleTimer(session);
      return { conflict: false, uploadedBytes: newSize };
    } catch (err) {
      // Sync exact disk size after an aborted/failed stream
      if (typeof err.committedOffset === 'number') {
        session.size = err.committedOffset;
      } else {
        await closeSessionHandle(session, false);
        try {
          session.size = (await fs.stat(session.partPath)).size;
        } catch {
          session.size = 0;
        }
      }
      armSessionIdleTimer(session);
      throw err;
    }
  });
}

export async function completeUpload(storageDir, uploadId) {
  const session = getOrCreateSessionSlot(storageDir, uploadId);

  return runInSessionLock(session, async () => {
    await ensureSessionLoaded(session);
    const meta = session.meta;
    await closeSessionHandle(session, false);

    const stat = await fs.stat(session.partPath);
    if (stat.size !== meta.fileSize) {
      session.size = stat.size;
      throw Object.assign(
        new Error(`文件尚未传完（已接收 ${stat.size} / ${meta.fileSize} 字节）`),
        { statusCode: 400 }
      );
    }

    const zoneRoot = getZoneRoot(storageDir, meta.zone);
    const dateFolder = meta.zone === 'phone-to-pc' ? getLocalDateFolder() : '';
    const targetDir = dateFolder ? path.join(zoneRoot, dateFolder) : zoneRoot;
    const finalPath = await getUniqueFilePath(targetDir, meta.fileName);

    await atomicRenameWithRetry(session.partPath, finalPath);
    await fs.unlink(session.metaPath).catch(() => {});
    activeSessions.delete(uploadId);

    const finalStat = await fs.stat(finalPath);
    const savedName = path.basename(finalPath);
    const relPath = dateFolder ? `${dateFolder}/${savedName}` : savedName;
    const { mime, kind } = getMimeAndKind(savedName);

    return {
      zone: meta.zone,
      path: relPath,
      name: savedName,
      dateFolder,
      size: finalStat.size,
      mtimeMs: finalStat.mtimeMs,
      mime,
      kind,
    };
  });
}

export async function writeDirectUpload(storageDir, { zone, fileName, expectedSize }, reqStream) {
  if (!isValidZone(zone)) {
    reqStream.resume();
    throw Object.assign(new Error('无效的分区'), { statusCode: 400 });
  }
  const cleanName = sanitizeFileName(fileName);
  const sizeNum = Number(expectedSize);
  if (!Number.isSafeInteger(sizeNum) || sizeNum < 0) {
    reqStream.resume();
    throw Object.assign(new Error('无效的文件大小'), { statusCode: 400 });
  }

  await assertEnoughDiskSpace(storageDir, sizeNum);

  const uploadsDir = getUploadsDir(storageDir);
  await fs.mkdir(uploadsDir, { recursive: true });
  const tempName = `direct-${crypto.randomBytes(12).toString('hex')}.part`;
  const partPath = path.join(uploadsDir, tempName);

  let fh = null;
  let received = 0;
  try {
    fh = await fs.open(partPath, 'w');
    received = await streamRequestToFileHandle(reqStream, fh, 0, sizeNum);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
      fh = null;
    }
    await fs.unlink(partPath).catch(() => {});
    throw err;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }

  if (received !== sizeNum) {
    await fs.unlink(partPath).catch(() => {});
    throw Object.assign(
      new Error(`文件不完整（已接收 ${received} / ${sizeNum} 字节）`),
      { statusCode: 400 }
    );
  }

  const zoneRoot = getZoneRoot(storageDir, zone);
  const dateFolder = zone === 'phone-to-pc' ? getLocalDateFolder() : '';
  const targetDir = dateFolder ? path.join(zoneRoot, dateFolder) : zoneRoot;
  const finalPath = await getUniqueFilePath(targetDir, cleanName);

  try {
    await atomicRenameWithRetry(partPath, finalPath);
  } catch (err) {
    await fs.unlink(partPath).catch(() => {});
    throw err;
  }

  const finalStat = await fs.stat(finalPath);
  const savedName = path.basename(finalPath);
  const relPath = dateFolder ? `${dateFolder}/${savedName}` : savedName;
  const { mime, kind } = getMimeAndKind(savedName);

  return {
    zone,
    path: relPath,
    name: savedName,
    dateFolder,
    size: finalStat.size,
    mtimeMs: finalStat.mtimeMs,
    mime,
    kind,
  };
}

export async function abortUpload(storageDir, uploadId) {
  const session = getOrCreateSessionSlot(storageDir, uploadId);
  await runInSessionLock(session, async () => {
    await closeSessionHandle(session, true);
    await fs.unlink(session.partPath).catch(() => {});
    await fs.unlink(session.metaPath).catch(() => {});
  });
}

export async function listZoneFiles(storageDir, zone) {
  const zoneRoot = getZoneRoot(storageDir, zone);
  await fs.mkdir(zoneRoot, { recursive: true });
  const results = [];

  async function walk(dir, relPrefix, dateFolder) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (zone === 'phone-to-pc') {
          const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const nextDate = dateFolder || entry.name;
          await walk(fullPath, nextRel, nextDate);
        }
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const { mime, kind } = getMimeAndKind(entry.name);
        results.push({
          path: relPath,
          name: entry.name,
          dateFolder: dateFolder || '',
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          mime,
          kind,
        });
      }
    }
  }

  await walk(zoneRoot, '', '');
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

async function calcDirBytesAndCount(dir) {
  let bytes = 0;
  let count = 0;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const sub = await calcDirBytesAndCount(fullPath);
        bytes += sub.bytes;
        count += sub.count;
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        bytes += stat.size;
        count += 1;
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return { bytes, count };
}

export async function getStorageStats(storageDir) {
  const [phone, pc, temp, freeDiskBytes] = await Promise.all([
    calcDirBytesAndCount(getZoneRoot(storageDir, 'phone-to-pc')),
    calcDirBytesAndCount(getZoneRoot(storageDir, 'pc-to-phone')),
    calcDirBytesAndCount(getUploadsDir(storageDir)),
    getFreeDiskBytes(storageDir),
  ]);
  return {
    phoneToPc: phone,
    pcToPhone: pc,
    tempBytes: temp.bytes,
    totalBytes: phone.bytes + pc.bytes + temp.bytes,
    freeDiskBytes,
  };
}

async function pruneEmptyDirs(dir, stopAt) {
  let current = path.resolve(dir);
  const root = path.resolve(stopAt);
  while (current !== root && isStrictlyInside(root, current)) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length === 0) {
        await fs.rmdir(current);
        current = path.dirname(current);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

export async function deleteFiles(storageDir, zone, relPaths) {
  const zoneRoot = getZoneRoot(storageDir, zone);
  if (!Array.isArray(relPaths)) {
    throw Object.assign(new Error('无效的文件列表'), { statusCode: 400 });
  }
  let deleted = 0;
  for (const relPath of relPaths) {
    try {
      const fullPath = await resolveSafeZonePath(storageDir, zone, relPath);
      await fs.unlink(fullPath);
      deleted += 1;
      if (zone === 'phone-to-pc') {
        await pruneEmptyDirs(path.dirname(fullPath), zoneRoot);
      }
    } catch (err) {
      if (err.statusCode === 404 || err.code === 'ENOENT') continue;
      throw err;
    }
  }
  return { deleted };
}

async function clearDirContents(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      await fs.rm(fullPath, { recursive: true, force: true });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function clearZoneUploads(storageDir, zone) {
  // Close any open in-memory session handles matching this zone first!
  const matchingSessions = Array.from(activeSessions.values()).filter(
    (s) => zone === 'all' || !s.meta || s.meta.zone === zone
  );
  await Promise.all(matchingSessions.map((s) => closeSessionHandle(s, true)));

  const uploadsDir = getUploadsDir(storageDir);
  try {
    const entries = await fs.readdir(uploadsDir);
    if (zone === 'all') {
      for (const name of entries) {
        await fs.rm(path.join(uploadsDir, name), { recursive: true, force: true });
      }
      return;
    }
    const metaFiles = entries.filter((name) => name.endsWith('.meta.json'));
    const referencedParts = new Set();
    for (const metaName of metaFiles) {
      const metaPath = path.join(uploadsDir, metaName);
      try {
        const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
        const id = metaName.slice(0, -'.meta.json'.length);
        if (meta.zone === zone) {
          await fs.unlink(metaPath).catch(() => {});
          await fs.unlink(path.join(uploadsDir, `${id}.part`)).catch(() => {});
        } else {
          referencedParts.add(`${id}.part`);
        }
      } catch {
        await fs.unlink(metaPath).catch(() => {});
      }
    }
    for (const name of entries) {
      if (name.endsWith('.part') && !referencedParts.has(name)) {
        const metaName = `${name.slice(0, -'.part'.length)}.meta.json`;
        try {
          await fs.access(path.join(uploadsDir, metaName));
        } catch {
          await fs.unlink(path.join(uploadsDir, name)).catch(() => {});
        }
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

export async function clearZone(storageDir, zone) {
  if (zone === 'all') {
    await clearZoneUploads(storageDir, 'all');
    await clearDirContents(getZoneRoot(storageDir, 'phone-to-pc'));
    await clearDirContents(getZoneRoot(storageDir, 'pc-to-phone'));
  } else if (isValidZone(zone)) {
    await clearZoneUploads(storageDir, zone);
    await clearDirContents(getZoneRoot(storageDir, zone));
  } else {
    throw Object.assign(new Error('无效的分区'), { statusCode: 400 });
  }
  await ensureStorageDirs(storageDir);
}

export async function exportFilesToFolder(
  storageDir,
  { zone, paths, targetDir, mode = 'move', keepDateFolder = false }
) {
  if (!isValidZone(zone)) {
    throw Object.assign(new Error('无效的分区'), { statusCode: 400 });
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    throw Object.assign(new Error('请先选择要存入的文件'), { statusCode: 400 });
  }
  if (mode !== 'move' && mode !== 'copy') {
    throw Object.assign(new Error('无效的导出模式（仅支持 move 或 copy）'), { statusCode: 400 });
  }
  if (typeof targetDir !== 'string' || !targetDir.trim() || targetDir.includes('\0')) {
    throw Object.assign(new Error('请输入有效的目标文件夹路径'), { statusCode: 400 });
  }
  const trimmedTarget = targetDir.trim().replace(/^"(.*)"$/, '$1');
  if (!path.isAbsolute(trimmedTarget)) {
    throw Object.assign(new Error('目标路径必须是完整的绝对路径（例如 D:\\照片\\旅行）'), {
      statusCode: 400,
    });
  }
  const resolvedTarget = path.resolve(trimmedTarget);

  const zoneRoot = getZoneRoot(storageDir, zone);
  const sources = [];
  let totalBytes = 0;
  let crossDriveBytes = 0;
  const targetRoot = path.parse(resolvedTarget).root.toLowerCase();

  for (const relPath of paths) {
    try {
      const srcPath = await resolveSafeZonePath(storageDir, zone, relPath);
      const stat = await fs.stat(srcPath);
      if (!stat.isFile()) continue;
      const normalizedRel = String(relPath).replace(/\\/g, '/');
      const parts = normalizedRel.split('/');
      const dateFolder =
        zone === 'phone-to-pc' && parts.length >= 2 && DATE_FOLDER_RE.test(parts[0])
          ? parts[0]
          : '';
      sources.push({
        srcPath,
        fileName: path.basename(srcPath),
        dateFolder,
        size: stat.size,
      });
      totalBytes += stat.size;
      const srcRoot = path.parse(srcPath).root.toLowerCase();
      if (mode === 'copy' || srcRoot !== targetRoot) {
        crossDriveBytes += stat.size;
      }
    } catch (err) {
      if (err.statusCode === 404 || err.code === 'ENOENT') continue;
      throw err;
    }
  }

  if (sources.length === 0) {
    throw Object.assign(new Error('未找到可存入的有效文件'), { statusCode: 404 });
  }

  await fs.mkdir(resolvedTarget, { recursive: true });
  const targetStat = await fs.stat(resolvedTarget);
  if (!targetStat.isDirectory()) {
    throw Object.assign(new Error('目标路径不是一个文件夹'), { statusCode: 400 });
  }

  if (crossDriveBytes > 0) {
    await assertEnoughDiskSpace(resolvedTarget, crossDriveBytes);
  }

  const savedNames = [];
  for (const item of sources) {
    const destDir =
      keepDateFolder && item.dateFolder
        ? path.join(resolvedTarget, item.dateFolder)
        : resolvedTarget;
    const destPath = await getUniqueFilePath(destDir, item.fileName);

    if (mode === 'move') {
      // Same-directory move is a no-op if user exported back into exact same path
      await atomicRenameWithRetry(item.srcPath, destPath);
      if (zone === 'phone-to-pc') {
        await pruneEmptyDirs(path.dirname(item.srcPath), zoneRoot);
      }
    } else {
      await fs.copyFile(item.srcPath, destPath);
    }
    savedNames.push(path.basename(destPath));
  }

  return {
    count: savedNames.length,
    totalBytes,
    targetDir: resolvedTarget,
    mode,
    savedNames,
  };
}
