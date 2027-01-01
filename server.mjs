import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import {
  buildAuthCookie,
  buildLogoutCookie,
  checkLoginRateLimit,
  clearLoginFailures,
  computeSessionToken,
  ensureSecret,
  isAuthenticated,
  recordLoginFailure,
  verifyPin,
} from './lib/auth.mjs';
import { addNote, clearNotes, deleteNote, listNotes } from './lib/clipboard.mjs';
import { getNetworkInfo, isAllowedQrUrl, isLoopbackAddress } from './lib/network.mjs';
import {
  abortUpload,
  cleanupStaleUploads,
  clearZone,
  closeAllUploadSessions,
  completeUpload,
  deleteFiles,
  ensureStorageDirs,
  exportFilesToFolder,
  getMimeAndKind,
  getStorageStats,
  initUpload,
  isValidZone,
  listZoneFiles,
  resolveSafeOpenDir,
  resolveSafeZonePath,
  writeDirectUpload,
  writeUploadChunk,
} from './lib/storage.mjs';
import { streamZipToResponse } from './lib/zip-stream.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const DEFAULT_CONFIG = {
  port: 8899,
  pin: '123456',
  storageDir: './storage',
  chunkSizeMB: 4,
  trustLocalhost: true,
  autoOpenBrowser: true,
};

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/upload-worker.js': { file: 'upload-worker.js', type: 'text/javascript; charset=utf-8' },
  '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
};

const configPath = process.env.CONFIG_PATH
  ? path.resolve(process.env.CONFIG_PATH)
  : path.join(__dirname, 'config.json');

async function loadConfig() {
  let fileCfg = {};
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    fileCfg = JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') {
      await fs.writeFile(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
      fileCfg = { ...DEFAULT_CONFIG };
    } else {
      throw err;
    }
  }

  const merged = { ...DEFAULT_CONFIG, ...fileCfg };
  const port = process.env.PORT ? Number(process.env.PORT) : Number(merged.port);
  const storageDir = process.env.STORAGE_DIR
    ? path.resolve(process.env.STORAGE_DIR)
    : path.resolve(path.dirname(configPath), merged.storageDir || './storage');
  const autoOpenBrowser =
    process.env.AUTO_OPEN_BROWSER !== undefined
      ? !['0', 'false', 'no'].includes(String(process.env.AUTO_OPEN_BROWSER).toLowerCase())
      : Boolean(merged.autoOpenBrowser);
  const chunkSizeMB = Math.min(32, Math.max(1, Number(merged.chunkSizeMB) || 4));

  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 8899,
    pin: String(merged.pin ?? '123456').trim(),
    storageDir,
    chunkSizeMB,
    chunkSize: chunkSizeMB * 1024 * 1024,
    trustLocalhost: Boolean(merged.trustLocalhost),
    autoOpenBrowser,
  };
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const raw = await readRawBody(req, maxBytes);
  const text = raw.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('JSON 格式错误'), { statusCode: 400 });
  }
}

async function readZipRequestBody(req) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const raw = await readRawBody(req, 2 * 1024 * 1024);
  const text = raw.toString('utf8');
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(text);
    const payload = params.get('payload');
    if (!payload) throw Object.assign(new Error('缺少 payload 参数'), { statusCode: 400 });
    try {
      return JSON.parse(payload);
    } catch {
      throw Object.assign(new Error('payload JSON 格式错误'), { statusCode: 400 });
    }
  }
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error('JSON 格式错误'), { statusCode: 400 });
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dash = spec.indexOf('-');
  if (dash === -1) return null;
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (startStr === '' && endStr === '') return null;

  let start;
  let end;
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? totalSize - 1 : Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  }

  if (start < 0 || start >= totalSize || end < start) {
    return { unsatisfiable: true };
  }
  end = Math.min(end, totalSize - 1);
  return { start, end, unsatisfiable: false };
}

function openUrlInBrowser(url) {
  if (process.platform === 'win32') {
    const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  }
}

function openFolderInExplorer(dirPath) {
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [dirPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  }
  return false;
}

const WIN_FOLDER_PICKER_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$initDir = $env:LANDROP_INIT_DIR
$selected = ''
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogRCW {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
    void SetOptions(uint fos);
    void GetOptions(out uint fos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(); void GetParent();
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  private static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);
  public static string Pick(IntPtr owner, string initialPath) {
    var dlg = (IFileOpenDialog)new FileOpenDialogRCW();
    uint opts; dlg.GetOptions(out opts);
    dlg.SetOptions(opts | 0x20u | 0x40u); // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
    dlg.SetTitle("选择要存入的目标文件夹");
    if (!string.IsNullOrEmpty(initialPath) && System.IO.Directory.Exists(initialPath)) {
      try {
        IShellItem folder;
        SHCreateItemFromParsingName(initialPath, IntPtr.Zero, typeof(IShellItem).GUID, out folder);
        dlg.SetFolder(folder);
      } catch {}
    }
    if (dlg.Show(owner) == 0) {
      IShellItem item; dlg.GetResult(out item);
      string path; item.GetDisplayName(0x80058000u, out path); // SIGDN_FILESYSPATH
      return path ?? "";
    }
    return "";
  }
}
"@ -ErrorAction Stop
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $owner.StartPosition = 'CenterScreen'
  $owner.Size = New-Object System.Drawing.Size(1, 1)
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0
  $owner.Show()
  $owner.Activate()
  $selected = [WinFolderPicker]::Pick($owner.Handle, $initDir)
  $owner.Close()
  $owner.Dispose()
} catch {
  $owner = New-Object System.Windows.Forms.Form
  $owner.TopMost = $true
  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
  $dlg.Description = "选择要存入的目标文件夹"
  $dlg.ShowNewFolderButton = $true
  if ($initDir -and (Test-Path -LiteralPath $initDir)) { $dlg.SelectedPath = $initDir }
  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    $selected = $dlg.SelectedPath
  }
  $dlg.Dispose()
  $owner.Dispose()
}
if ($selected) { [Console]::Out.Write($selected) }
`;

function pickWindowsFolder(initialDir = '') {
  if (process.platform !== 'win32') {
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', WIN_FOLDER_PICKER_PS],
      {
        env: { ...process.env, LANDROP_INIT_DIR: String(initialDir || '') },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      if (code === 0) {
        resolve(stdout);
      } else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        reject(new Error(stderr || `文件夹选择框退出异常 (${code})`));
      }
    });
  });
}

const config = await loadConfig();
await ensureStorageDirs(config.storageDir);
await cleanupStaleUploads(config.storageDir);
const secret = await ensureSecret(config.storageDir);

const sseClients = new Set();

function broadcast(event, data = {}) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Debounced SSE notification so 100-photo bursts never cause O(N^2) stat walks
let broadcastTimer = null;
const pendingBroadcastZones = new Set();

function scheduleBroadcastFilesChanged(zone) {
  if (zone) pendingBroadcastZones.add(zone);
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(async () => {
    broadcastTimer = null;
    const zones = Array.from(pendingBroadcastZones);
    pendingBroadcastZones.clear();
    const notifyZone = zones.length === 1 ? zones[0] : 'all';
    try {
      const stats = await getStorageStats(config.storageDir);
      broadcast('files-changed', { zone: notifyZone });
      broadcast('stats-changed', stats);
    } catch {
      broadcast('files-changed', { zone: notifyZone });
    }
  }, 800);
  broadcastTimer.unref();
}

// Keep SSE connections alive every 25s
const sseHeartbeat = setInterval(() => {
  for (const res of sseClients) {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      continue;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 25000);
sseHeartbeat.unref();

const server = http.createServer(async (req, res) => {
  // Security baseline headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  try {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    // --- Public Static Assets ---
    if (method === 'GET' && Object.hasOwn(STATIC_FILES, pathname)) {
      const asset = STATIC_FILES[pathname];
      const fullPath = path.join(PUBLIC_DIR, asset.file);
      const data = await fs.readFile(fullPath);
      const noCache =
        pathname === '/' ||
        pathname === '/index.html' ||
        pathname === '/app.js' ||
        pathname === '/upload-worker.js' ||
        pathname === '/style.css';
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Cache-Control': noCache ? 'no-store, no-cache, must-revalidate' : 'public, max-age=3600',
      });
      res.end(data);
      return;
    }

    // --- Public Auth Endpoints ---
    if (method === 'GET' && pathname === '/api/auth/status') {
      const auth = isAuthenticated(req, config, secret);
      sendJson(res, 200, {
        authenticated: auth.ok,
        isLocalhost: auth.isLocalhost,
        pinRequired: Boolean(config.pin),
        chunkSize: config.chunkSize,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const ip = req.socket?.remoteAddress || 'unknown';
      const rate = checkLoginRateLimit(ip);
      if (!rate.allowed) {
        sendJson(
          res,
          429,
          { error: `错误次数过多，请 ${rate.retryAfterSec} 秒后再试` },
          { 'Retry-After': String(rate.retryAfterSec) }
        );
        return;
      }
      const body = await readJsonBody(req);
      if (!verifyPin(body.pin, config.pin)) {
        recordLoginFailure(ip);
        sendJson(res, 401, { error: '密码不正确，请重试' });
        return;
      }
      clearLoginFailures(ip);
      const token = computeSessionToken(secret, config.pin);
      sendJson(
        res,
        200,
        { ok: true, authenticated: true },
        { 'Set-Cookie': buildAuthCookie(token) }
      );
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildLogoutCookie() });
      return;
    }

    // --- Auth Gate for all remaining /api/* routes ---
    if (pathname.startsWith('/api/')) {
      const auth = isAuthenticated(req, config, secret);
      if (!auth.ok) {
        sendJson(res, 401, { error: '请先输入 6 位密码登录' });
        return;
      }

      // Network info
      if (method === 'GET' && pathname === '/api/network') {
        const netInfo = getNetworkInfo(config.port);
        const payload = {
          ...netInfo,
          isLocalhost: auth.isLocalhost,
          chunkSize: config.chunkSize,
        };
        if (auth.isLocalhost) {
          payload.pin = config.pin;
          payload.storageDir = config.storageDir;
        }
        sendJson(res, 200, payload);
        return;
      }

      // Offline local SVG QR code
      if (method === 'GET' && pathname === '/api/network/qr') {
        const netInfo = getNetworkInfo(config.port);
        const targetUrl = reqUrl.searchParams.get('url') || netInfo.recommendedUrl;
        if (!isAllowedQrUrl(targetUrl, netInfo)) {
          sendJson(res, 400, { error: '不允许的二维码地址' });
          return;
        }
        const svg = await QRCode.toString(targetUrl, {
          type: 'svg',
          margin: 2,
          width: 220,
          color: { dark: '#111827', light: '#ffffff' },
        });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(svg);
        return;
      }

      // Storage stats
      if (method === 'GET' && pathname === '/api/stats') {
        const stats = await getStorageStats(config.storageDir);
        sendJson(res, 200, stats);
        return;
      }

      // Server-Sent Events
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // List files in zone
      if (method === 'GET' && pathname === '/api/files') {
        const zone = reqUrl.searchParams.get('zone');
        if (!isValidZone(zone)) {
          sendJson(res, 400, { error: '无效的分区' });
          return;
        }
        const files = await listZoneFiles(config.storageDir, zone);
        sendJson(res, 200, { zone, files });
        return;
      }

      // Stream raw file (supports HTTP Range for smooth 4K video seeking)
      if (method === 'GET' && pathname === '/api/files/raw') {
        const zone = reqUrl.searchParams.get('zone');
        const relPath = reqUrl.searchParams.get('path');
        const download = reqUrl.searchParams.get('download') === '1';
        if (!isValidZone(zone) || !relPath) {
          sendJson(res, 400, { error: '缺少参数' });
          return;
        }
        const fullPath = await resolveSafeZonePath(config.storageDir, zone, relPath);
        const stat = await fs.stat(fullPath);
        if (!stat.isFile()) {
          sendJson(res, 404, { error: '文件不存在' });
          return;
        }

        const fileName = path.basename(fullPath);
        const { mime } = getMimeAndKind(fileName);
        const encoded = encodeURIComponent(fileName);
        const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
        const lastModified = stat.mtime.toUTCString();

        const commonHeaders = {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'ETag': etag,
          'Last-Modified': lastModified,
          'Cache-Control': download ? 'no-store' : 'private, max-age=300',
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="file"; filename*=UTF-8''${encoded}`,
        };

        // Honor Range on BOTH preview and download=1 so 100 GB+ downloads support native resume!
        const rangeHeader = req.headers.range;
        const ifRange = req.headers['if-range'];
        let allowRange = Boolean(rangeHeader && stat.size > 0);
        if (allowRange && ifRange) {
          const trimmed = String(ifRange).trim();
          if (trimmed !== etag && trimmed !== lastModified) {
            allowRange = false;
          }
        }

        if (allowRange) {
          const range = parseRangeHeader(rangeHeader, stat.size);
          if (range?.unsatisfiable) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return;
          }
          if (range) {
            res.writeHead(206, {
              ...commonHeaders,
              'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
              'Content-Length': range.end - range.start + 1,
            });
            const stream = fsSync.createReadStream(fullPath, {
              start: range.start,
              end: range.end,
              highWaterMark: 2 * 1024 * 1024,
            });
            stream.on('error', () => res.destroy());
            res.on('close', () => stream.destroy());
            stream.pipe(res);
            return;
          }
        }

        res.writeHead(200, {
          ...commonHeaders,
          'Content-Length': stat.size,
        });
        const stream = fsSync.createReadStream(fullPath, {
          highWaterMark: 2 * 1024 * 1024,
        });
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }

      // Streaming multi-file ZIP download
      if (method === 'POST' && pathname === '/api/files/zip') {
        const body = await readZipRequestBody(req);
        const zone = body.zone;
        const paths = body.paths;
        if (!isValidZone(zone)) {
          sendJson(res, 400, { error: '无效的分区' });
          return;
        }
        let targetPaths = Array.isArray(paths) ? paths : [];
        if (targetPaths.length === 0) {
          const allFiles = await listZoneFiles(config.storageDir, zone);
          targetPaths = allFiles.map((f) => f.path);
        }
        if (targetPaths.length === 0) {
          sendJson(res, 400, { error: '没有可打包的文件' });
          return;
        }

        const entries = [];
        for (const relPath of targetPaths) {
          try {
            const absPath = await resolveSafeZonePath(config.storageDir, zone, relPath);
            const stat = await fs.stat(absPath);
            if (!stat.isFile()) continue;
            entries.push({
              absPath,
              zipName: String(relPath).replace(/\\/g, '/'),
              size: stat.size,
              mtime: stat.mtime,
            });
          } catch (err) {
            if (err.statusCode === 404) continue;
            throw err;
          }
        }
        if (entries.length === 0) {
          sendJson(res, 404, { error: '未找到有效文件' });
          return;
        }

        const zoneLabel = zone === 'phone-to-pc' ? '手机发电脑' : '电脑发手机';
        const stamp = new Date().toISOString().slice(0, 10);
        await streamZipToResponse(res, entries, `${zoneLabel}_${stamp}.zip`);
        return;
      }

      // Delete specific files
      if (method === 'DELETE' && pathname === '/api/files') {
        const body = await readJsonBody(req);
        const result = await deleteFiles(config.storageDir, body.zone, body.paths);
        const stats = await getStorageStats(config.storageDir);
        broadcast('files-changed', { zone: body.zone });
        broadcast('stats-changed', stats);
        sendJson(res, 200, { ok: true, ...result, stats });
        return;
      }

      // Clear entire zone (or all)
      if (method === 'POST' && pathname === '/api/files/clear') {
        const body = await readJsonBody(req);
        const zone = body.zone;
        await clearZone(config.storageDir, zone);
        const stats = await getStorageStats(config.storageDir);
        broadcast('files-changed', { zone });
        broadcast('stats-changed', stats);
        sendJson(res, 200, { ok: true, stats });
        return;
      }

      // Chunked resumable upload: init
      if (method === 'POST' && pathname === '/api/upload/init') {
        const body = await readJsonBody(req);
        const info = await initUpload(config.storageDir, {
          zone: body.zone,
          fileName: body.fileName,
          fileSize: body.fileSize,
          lastModified: body.lastModified,
          chunkSize: config.chunkSize,
        });
        console.log(
          `[初始化] ${body.zone} ${info.fileName} (${formatBytes(Number(body.fileSize) || 0)}, 分片 ${formatBytes(info.chunkSize)}, 已传 ${formatBytes(info.uploadedBytes)})`
        );
        sendJson(res, 200, info);
        return;
      }

      // Chunked resumable upload: chunk
      if (method === 'POST' && pathname === '/api/upload/chunk') {
        const uploadId = reqUrl.searchParams.get('uploadId') || '';
        const offsetRaw = reqUrl.searchParams.get('offset');
        const offset = Number(offsetRaw);
        const result = await writeUploadChunk(config.storageDir, uploadId, offset, req);
        if (result.conflict) {
          sendJson(res, 409, {
            error: '分片偏移不一致，已返回最新进度',
            uploadedBytes: result.uploadedBytes,
          });
          return;
        }
        sendJson(res, 200, { ok: true, uploadedBytes: result.uploadedBytes });
        return;
      }

      // Fast single-shot atomic streaming upload (for photos/files <= 16 MB)
      if (method === 'POST' && pathname === '/api/upload/direct') {
        const zone = String(req.headers['x-zone'] || '').trim();
        const encodedName = String(req.headers['x-file-name'] || 'file');
        let fileName = 'file';
        try {
          fileName = decodeURIComponent(encodedName);
        } catch {
          fileName = encodedName;
        }
        const expectedSize = Number(req.headers['x-file-size']);
        const file = await writeDirectUpload(
          config.storageDir,
          { zone, fileName, expectedSize },
          req
        );
        console.log(`[完成] ${file.zone} ${file.name} (${formatBytes(file.size)})`);
        scheduleBroadcastFilesChanged(file.zone);
        sendJson(res, 200, { ok: true, file });
        return;
      }

      // Chunked resumable upload: complete
      if (method === 'POST' && pathname === '/api/upload/complete') {
        const body = await readJsonBody(req);
        const file = await completeUpload(config.storageDir, body.uploadId);
        console.log(`[完成] ${file.zone} ${file.name} (${formatBytes(file.size)})`);
        scheduleBroadcastFilesChanged(file.zone);
        sendJson(res, 200, { ok: true, file });
        return;
      }

      // Chunked resumable upload: abort
      if (method === 'POST' && pathname === '/api/upload/abort') {
        const body = await readJsonBody(req);
        await abortUpload(config.storageDir, body.uploadId);
        const stats = await getStorageStats(config.storageDir);
        broadcast('stats-changed', stats);
        sendJson(res, 200, { ok: true, stats });
        return;
      }

      // Clipboard endpoints
      if (method === 'GET' && pathname === '/api/clipboard') {
        const notes = await listNotes(config.storageDir);
        sendJson(res, 200, { notes });
        return;
      }

      if (method === 'POST' && pathname === '/api/clipboard') {
        const body = await readJsonBody(req);
        const note = await addNote(config.storageDir, body.text, body.device || (auth.isLocalhost ? '电脑' : '手机'));
        broadcast('clipboard-changed', {});
        sendJson(res, 200, { ok: true, note });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/clipboard') {
        const id = reqUrl.searchParams.get('id') || '';
        const result = await deleteNote(config.storageDir, id);
        broadcast('clipboard-changed', {});
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/clipboard/clear') {
        await clearNotes(config.storageDir);
        broadcast('clipboard-changed', {});
        sendJson(res, 200, { ok: true });
        return;
      }

      // Localhost-ONLY: open native Windows folder picker dialog
      if (method === 'POST' && pathname === '/api/system/pick-folder') {
        if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
          sendJson(res, 403, { error: '仅允许电脑本机选择本地文件夹' });
          return;
        }
        const body = await readJsonBody(req);
        const picked = await pickWindowsFolder(body.initialDir || '');
        sendJson(res, 200, { ok: true, canceled: !picked, path: picked || '' });
        return;
      }

      // Localhost-ONLY: export (move or copy) selected files into a user-chosen folder
      if (method === 'POST' && pathname === '/api/files/export-to-folder') {
        if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
          sendJson(res, 403, { error: '仅允许电脑本机存入本地文件夹' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await exportFilesToFolder(config.storageDir, {
          zone: body.zone,
          paths: body.paths,
          targetDir: body.targetDir,
          mode: body.mode === 'copy' ? 'copy' : 'move',
          keepDateFolder: Boolean(body.keepDateFolder),
        });
        const stats = await getStorageStats(config.storageDir);
        console.log(
          `[存入] ${result.mode === 'move' ? '移动' : '复制'} ${result.count} 个文件 (${formatBytes(result.totalBytes)}) -> ${result.targetDir}`
        );
        if (result.mode === 'move') {
          broadcast('files-changed', { zone: body.zone });
          broadcast('stats-changed', stats);
        }
        if (body.openAfter) {
          openFolderInExplorer(result.targetDir);
        }
        sendJson(res, 200, { ok: true, ...result, stats });
        return;
      }

      // Localhost-ONLY: gracefully stop background server process
      if (method === 'POST' && pathname === '/api/system/shutdown') {
        if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
          sendJson(res, 403, { error: '仅允许电脑本机停止服务' });
          return;
        }
        sendJson(res, 200, { ok: true });
        setTimeout(async () => {
          clearInterval(sseHeartbeat);
          for (const clientRes of sseClients) {
            try { clientRes.end(); } catch {}
          }
          sseClients.clear();
          await closeAllUploadSessions().catch(() => {});
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 1500).unref();
        }, 200);
        return;
      }

      // Localhost-ONLY: open local directory in Windows Explorer
      if (method === 'POST' && pathname === '/api/system/open-folder') {
        if (!isLoopbackAddress(req.socket?.remoteAddress || '')) {
          sendJson(res, 403, { error: '仅允许电脑本机执行打开文件夹操作' });
          return;
        }
        const body = await readJsonBody(req);
        let targetDir;
        if (body.customPath && typeof body.customPath === 'string' && path.isAbsolute(body.customPath.trim())) {
          const candidate = path.resolve(body.customPath.trim());
          const st = await fs.stat(candidate);
          if (!st.isDirectory()) {
            sendJson(res, 400, { error: '目标路径不是文件夹' });
            return;
          }
          targetDir = candidate;
        } else {
          targetDir = await resolveSafeOpenDir(config.storageDir, body.zone, body.dateFolder);
        }
        const opened = openFolderInExplorer(targetDir);
        sendJson(res, 200, { ok: opened, path: targetDir });
        return;
      }

      sendJson(res, 404, { error: '接口不存在' });
      return;
    }

    sendJson(res, 404, { error: '页面不存在' });
  } catch (err) {
    if (err.statusCode === 499) {
      // Client aborted upload mid-chunk — silent close
      if (!res.headersSent) res.destroy();
      return;
    }
    const status = Number.isInteger(err.statusCode) ? err.statusCode : 500;
    if (status >= 500) {
      console.error('[Server Error]', err);
    } else if (req.url?.startsWith('/api/upload/')) {
      console.warn(`[上传错误] ${status} ${req.url}: ${err.message}`);
    }
    if (!res.headersSent) {
      sendJson(res, status, { error: err.message || '服务器内部错误' });
    } else if (!res.destroyed) {
      res.end();
    }
  }
});

// Prevent large video uploads / downloads and mobile keep-alive reuse races from timing out
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

// Disable TCP Nagle delay so sequential 100-photo uploads stay snappy
server.on('connection', (socket) => {
  socket.setNoDelay(true);
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.log('');
    console.log(`[提示] 局域网速传站已在运行中（端口 ${config.port}），正在直接为你打开控制台...`);
    console.log(`  电脑本机地址 : http://127.0.0.1:${config.port}`);
    console.log('');
    if (config.autoOpenBrowser) {
      openUrlInBrowser(`http://127.0.0.1:${config.port}`);
    }
    clearInterval(sseHeartbeat);
    process.exit(0);
  }
  console.error('[启动失败]', err);
  clearInterval(sseHeartbeat);
  process.exit(1);
});

server.listen(config.port, '0.0.0.0', async () => {
  const netInfo = getNetworkInfo(config.port);
  const stats = await getStorageStats(config.storageDir).catch(() => ({ totalBytes: 0 }));

  console.log('');
  console.log('====================================================');
  console.log('          局域网速传站 已启动（纯离线本地运行）');
  console.log('====================================================');
  console.log(`  电脑本机地址 : http://127.0.0.1:${config.port}`);
  console.log(`  手机推荐地址 : ${netInfo.recommendedUrl}`);
  console.log(`  主机名地址   : ${netInfo.mdnsUrl}`);
  console.log(`  访问密码     : ${config.pin}`);
  console.log(`  中转存储目录 : ${config.storageDir}`);
  console.log(`  当前占用空间 : ${formatBytes(stats.totalBytes)}`);
  console.log('----------------------------------------------------');
  if (netInfo.interfaces.length > 0) {
    console.log('  已检测到的本机 IPv4 网卡：');
    for (const item of netInfo.interfaces) {
      console.log(`    - ${item.label}`);
    }
  } else {
    console.log('  未检测到局域网 IPv4 网卡，请确认已连接 Wi-Fi');
  }
  console.log('====================================================');
  console.log('  提示：关闭此窗口即可停止服务。');
  console.log('');

  if (config.autoOpenBrowser) {
    openUrlInBrowser(`http://127.0.0.1:${config.port}`);
  }
});

process.on('SIGINT', async () => {
  clearInterval(sseHeartbeat);
  await closeAllUploadSessions().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
});
