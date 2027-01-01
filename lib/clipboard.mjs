import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_NOTE_BYTES = 200 * 1024;
const MAX_NOTES = 200;

function getClipboardPath(storageDir) {
  return path.join(path.resolve(storageDir), '_clipboard.json');
}

async function readNotes(storageDir) {
  const filePath = getClipboardPath(storageDir);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    return [];
  }
}

async function writeNotes(storageDir, notes) {
  await fs.mkdir(path.resolve(storageDir), { recursive: true });
  const filePath = getClipboardPath(storageDir);
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(notes, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

export async function listNotes(storageDir) {
  return readNotes(storageDir);
}

export async function addNote(storageDir, text, deviceLabel = '设备') {
  if (typeof text !== 'string') {
    throw Object.assign(new Error('内容不能为空'), { statusCode: 400 });
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw Object.assign(new Error('内容不能为空'), { statusCode: 400 });
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_NOTE_BYTES) {
    throw Object.assign(new Error('文本超过 200KB 限制'), { statusCode: 400 });
  }
  const notes = await readNotes(storageDir);
  const note = {
    id: crypto.randomBytes(8).toString('hex'),
    text: trimmed,
    device: String(deviceLabel || '设备').slice(0, 32),
    createdAt: Date.now(),
  };
  notes.unshift(note);
  if (notes.length > MAX_NOTES) {
    notes.length = MAX_NOTES;
  }
  await writeNotes(storageDir, notes);
  return note;
}

export async function deleteNote(storageDir, id) {
  const notes = await readNotes(storageDir);
  const next = notes.filter((item) => item.id !== id);
  await writeNotes(storageDir, next);
  return { deleted: notes.length - next.length };
}

export async function clearNotes(storageDir) {
  await writeNotes(storageDir, []);
}
