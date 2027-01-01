'use strict';

/**
 * Dedicated Background Upload Web Worker (v4.0 Ultra)
 * - Isolates 100% of File.slice(), XHR streaming, stall watchdog, retry loops,
 *   and byte-offset resync OFF the UI Main Thread.
 * - Adaptive hybrid scheduling:
 *   <= 8 MB: 2 parallel direct atomic streams (/api/upload/direct)
 *   8 MB - 32 MB: solo chunked priority lane ahead of huge files
 *   > 32 MB (up to 100 GB+): dedicated solo adaptive chunked lane (up to 64 MB chunks)
 * - Coalesces telemetry to at most 4 Hz (250 ms) with lightweight plain objects
 *   so the UI Main Thread stays locked at 60/120 FPS even on 100 GB / 500-file bursts.
 */

const DIRECT_UPLOAD_LIMIT = 8 * 1024 * 1024;
const PRIORITY_SMALL_THRESHOLD = 32 * 1024 * 1024;
const SMALL_FILE_CONCURRENCY = 2;
const STALL_TIMEOUT_MS = 25000;
const FINALIZE_TIMEOUT_MS = 60000;
const INIT_COMPLETE_TIMEOUT_MS = 20000;
const MAX_RETRIES = 12;
const RETRY_DELAYS_MS = [500, 1000, 1500, 2500, 4000, 5000, 6000, 8000, 10000, 10000, 12000];
const TELEMETRY_INTERVAL_MS = 250; // Strict 4 Hz UI telemetry cap

let defaultChunkSize = 4 * 1024 * 1024;
let queue = [];
let uploadingActive = false;
let paused = false;
let stopRequested = false;
let activeXhrs = new Set();
let onlineWaiters = [];

let structureVersion = 1;
let telemetryTimer = null;
let lastTelemetryTime = 0;

let batchStartTime = 0;
let batchSpeedBps = 0;
let batchLastBytes = 0;
let batchLastTime = 0;

function bumpStructure() {
  structureVersion += 1;
}

function retryDelay(attempt) {
  return RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)] || 12000;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitForOnlineIfNeeded() {
  if (self.navigator && self.navigator.onLine !== false) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onlineWaiters = onlineWaiters.filter((fn) => fn !== done);
      resolve();
    };
    const timer = setTimeout(done, 30000);
    onlineWaiters.push(done);
  });
}

function notifyOnline() {
  const waiters = onlineWaiters.slice();
  onlineWaiters = [];
  for (const fn of waiters) fn();
}

function releaseTaskFile(task, releasedIds) {
  if (!task) return;
  if (task.file !== null) {
    task.file = null;
    if (releasedIds) releasedIds.push(task.id);
    else postMessage({ type: 'release-handles', ids: [task.id] });
  }
}

function buildTelemetryPayload() {
  const totalCount = queue.length;
  let totalBytes = 0;
  let uploadedBytes = 0;

  const activeList = [];
  const errorList = [];
  const pendingList = [];
  const doneList = [];

  for (let i = 0; i < queue.length; i++) {
    const t = queue[i];
    totalBytes += t.size;
    if (t.status === 'done') {
      uploadedBytes += t.size;
      doneList.push(t);
    } else if (t.status === 'error') {
      uploadedBytes += Math.min(t.size, t.uploadedBytes);
      errorList.push(t);
    } else if (t.status === 'uploading') {
      uploadedBytes += Math.min(t.size, t.uploadedBytes);
      activeList.push(t);
    } else {
      uploadedBytes += Math.min(t.size, t.uploadedBytes);
      pendingList.push(t);
    }
  }

  let speedBps = 0;
  let etaSec = 0;
  if (activeList.length > 0 && uploadingActive && !paused) {
    const now = performance.now();
    const elapsedWindow = (now - batchLastTime) / 1000;
    if (elapsedWindow >= 0.45) {
      const deltaBytes = Math.max(0, uploadedBytes - batchLastBytes);
      const instantSpeed = deltaBytes / elapsedWindow;
      batchSpeedBps = batchSpeedBps > 0 ? batchSpeedBps * 0.65 + instantSpeed * 0.35 : instantSpeed;
      batchLastBytes = uploadedBytes;
      batchLastTime = now;
    }
    speedBps = batchSpeedBps;
    if (speedBps > 0) {
      etaSec = Math.max(0, (totalBytes - uploadedBytes) / speedBps);
    }
  } else if (!uploadingActive && !paused && errorList.length === 0 && totalCount > 0 && batchStartTime > 0) {
    const totalElapsed = Math.max(0.1, (performance.now() - batchStartTime) / 1000);
    if (totalBytes > 0) speedBps = totalBytes / totalElapsed;
  }

  const project = (t) => ({
    id: t.id,
    name: t.name,
    size: t.size,
    status: t.status,
    uploadedBytes: Math.min(t.size, t.uploadedBytes),
    speedBps: t.speedBps,
    retryNote: t.retryNote,
    error: t.error,
  });

  const showPending = pendingList.slice(0, 5);
  const showDone = doneList.slice(-4).reverse();

  return {
    type: 'telemetry',
    structureVersion,
    uploadingActive,
    paused,
    totalCount,
    doneCount: doneList.length,
    failedCount: errorList.length,
    pendingCount: pendingList.length,
    activeCount: activeList.length,
    totalBytes,
    uploadedBytes,
    speedBps,
    etaSec,
    activeItems: activeList.map(project),
    errorItems: errorList.map(project),
    pendingItems: showPending.map(project),
    hiddenPendingCount: Math.max(0, pendingList.length - showPending.length),
    doneItems: showDone.map(project),
    hiddenDoneCount: Math.max(0, doneList.length - showDone.length),
  };
}

function emitTelemetry(force = false) {
  if (force) {
    if (telemetryTimer) {
      clearTimeout(telemetryTimer);
      telemetryTimer = null;
    }
    lastTelemetryTime = performance.now();
    postMessage(buildTelemetryPayload());
    return;
  }
  if (telemetryTimer) return;
  const elapsed = performance.now() - lastTelemetryTime;
  const waitMs = Math.max(0, TELEMETRY_INTERVAL_MS - elapsed);
  telemetryTimer = setTimeout(() => {
    telemetryTimer = null;
    lastTelemetryTime = performance.now();
    postMessage(buildTelemetryPayload());
  }, waitMs);
}

function pickNextPendingTask(runningTasks) {
  if (paused || stopRequested) return null;

  const hasLargeRunning = runningTasks.some((t) => t.size > DIRECT_UPLOAD_LIMIT);
  if (hasLargeRunning) return null;

  // Priority 1: <= 32 MB files (e.g. 100+ original photos) go ahead of multi-GB videos
  const smallCandidate = queue.find(
    (t) => t.status === 'pending' && t.size <= PRIORITY_SMALL_THRESHOLD
  );
  if (smallCandidate) {
    if (smallCandidate.size <= DIRECT_UPLOAD_LIMIT) {
      return runningTasks.length < SMALL_FILE_CONCURRENCY ? smallCandidate : null;
    }
    return runningTasks.length === 0 ? smallCandidate : null;
  }

  // Priority 2: > 32 MB files (up to 100 GB+) get dedicated solo bandwidth
  if (runningTasks.length > 0) return null;
  return queue.find((t) => t.status === 'pending') || null;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = INIT_COMPLETE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('控制请求超时');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithRetry(task, url, options, label, timeoutMs = INIT_COMPLETE_TIMEOUT_MS) {
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (stopRequested || paused) throw new Error('__PAUSED_OR_STOPPED__');
    try {
      await waitForOnlineIfNeeded();
      const { res, data } = await fetchJsonWithTimeout(url, options, timeoutMs);
      task.retryNote = '';
      if (res.status === 401) {
        postMessage({ type: 'auth-expired' });
        throw new Error('登录已失效，请重新输入密码');
      }
      if (res.status === 507) {
        throw new Error(data.error || '电脑磁盘空间不足');
      }
      if (!res.ok) {
        throw new Error(data.error || `${label}失败 (HTTP ${res.status})`);
      }
      return data;
    } catch (err) {
      lastErr = err;
      const msg = err.message || '';
      if (stopRequested || paused || msg === '__PAUSED_OR_STOPPED__' || /登录已失效|磁盘空间不足/.test(msg)) {
        throw err;
      }
      if (attempt < MAX_RETRIES) {
        task.retryNote = `网络波动，第 ${attempt}/${MAX_RETRIES} 次重连中...`;
        emitTelemetry(false);
        await sleep(retryDelay(attempt));
      }
    }
  }
  throw lastErr || new Error(`${label}失败`);
}

function xhrPostBinary(url, body, headers, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    activeXhrs.add(xhr);
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        xhr.setRequestHeader(k, String(v));
      }
    }

    let lastLoaded = 0;
    let stalledOut = false;
    let watchdog = null;

    const armWatchdog = (ms) => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        stalledOut = true;
        try { xhr.abort(); } catch {}
      }, ms);
    };

    armWatchdog(STALL_TIMEOUT_MS);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        if (ev.loaded > lastLoaded) {
          lastLoaded = ev.loaded;
          armWatchdog(ev.loaded >= ev.total ? FINALIZE_TIMEOUT_MS : STALL_TIMEOUT_MS);
        }
        if (typeof onProgress === 'function') onProgress(ev.loaded);
      } else {
        armWatchdog(STALL_TIMEOUT_MS);
      }
    };

    xhr.upload.onload = () => {
      armWatchdog(FINALIZE_TIMEOUT_MS);
    };

    const cleanup = () => {
      if (watchdog) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      activeXhrs.delete(xhr);
    };

    xhr.onload = () => {
      cleanup();
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      resolve({ status: xhr.status, data });
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('网络连接中断'));
    };

    xhr.ontimeout = () => {
      cleanup();
      reject(new Error('传输响应超时'));
    };

    xhr.onabort = () => {
      cleanup();
      if (stalledOut) {
        reject(new Error('传输停滞超时，准备重连'));
      } else {
        reject(new Error('__PAUSED_OR_STOPPED__'));
      }
    };

    xhr.send(body);
  });
}

async function uploadDirectTask(task) {
  const file = task.file;
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (stopRequested || paused) throw new Error('__PAUSED_OR_STOPPED__');
    task.uploadedBytes = 0;
    let lastSpeedBytes = 0;
    let lastSpeedTime = performance.now();
    try {
      await waitForOnlineIfNeeded();
      const { status, data } = await xhrPostBinary(
        '/api/upload/direct',
        file,
        {
          'X-Zone': task.zone,
          'X-File-Name': encodeURIComponent(task.name),
          'X-File-Size': String(task.size),
        },
        (loaded) => {
          task.retryNote = '';
          task.uploadedBytes = Math.min(task.size, loaded);
          const now = performance.now();
          const elapsedSec = (now - lastSpeedTime) / 1000;
          if (elapsedSec >= 0.35) {
            task.speedBps = Math.max(0, (task.uploadedBytes - lastSpeedBytes) / elapsedSec);
            lastSpeedBytes = task.uploadedBytes;
            lastSpeedTime = now;
          }
          emitTelemetry(false);
        }
      );
      task.retryNote = '';
      if (status === 401) {
        postMessage({ type: 'auth-expired' });
        throw new Error('登录已失效，请重新输入密码');
      }
      if (status === 507) {
        throw new Error(data.error || '电脑磁盘空间不足');
      }
      if (status < 200 || status >= 300) {
        throw new Error(data.error || `HTTP ${status}`);
      }
      return;
    } catch (err) {
      lastErr = err;
      task.uploadedBytes = 0;
      const msg = err.message || '';
      if (stopRequested || paused || msg === '__PAUSED_OR_STOPPED__' || /登录已失效|磁盘空间不足/.test(msg)) {
        throw err;
      }
      if (attempt < MAX_RETRIES) {
        task.retryNote = `网络波动，第 ${attempt}/${MAX_RETRIES} 次重传中...`;
        emitTelemetry(false);
        await sleep(retryDelay(attempt));
      }
    }
  }
  throw lastErr || new Error('上传失败');
}

async function uploadChunkedTask(task) {
  const file = task.file;
  const initData = await fetchJsonWithRetry(
    task,
    '/api/upload/init',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        zone: task.zone,
        fileName: task.name,
        fileSize: task.size,
        lastModified: task.lastModified || 0,
      }),
    },
    '初始化上传'
  );

  const uploadId = initData.uploadId;
  const chunkSize = Number(initData.chunkSize) || defaultChunkSize;
  let offset = Number(initData.uploadedBytes) || 0;
  task.uploadId = uploadId;
  task.uploadedBytes = offset;
  emitTelemetry(false);

  let lastSpeedBytes = offset;
  let lastSpeedTime = performance.now();

  while (offset < task.size) {
    if (stopRequested || paused) throw new Error('__PAUSED_OR_STOPPED__');
    const end = Math.min(task.size, offset + chunkSize);
    const blob = file.slice(offset, end);

    let chunkOk = false;
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      if (stopRequested || paused) throw new Error('__PAUSED_OR_STOPPED__');
      try {
        await waitForOnlineIfNeeded();
        const { status, data } = await xhrPostBinary(
          `/api/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`,
          blob,
          null,
          (loaded) => {
            task.retryNote = '';
            const currentBytes = Math.min(task.size, offset + loaded);
            task.uploadedBytes = currentBytes;
            const now = performance.now();
            const elapsedSec = (now - lastSpeedTime) / 1000;
            if (elapsedSec >= 0.4) {
              task.speedBps = Math.max(0, (currentBytes - lastSpeedBytes) / elapsedSec);
              lastSpeedBytes = currentBytes;
              lastSpeedTime = now;
            }
            emitTelemetry(false);
          }
        );

        task.retryNote = '';
        if (status === 401) {
          postMessage({ type: 'auth-expired' });
          throw new Error('登录已失效，请重新输入密码');
        }
        if (status === 507) {
          throw new Error(data.error || '电脑磁盘空间不足');
        }
        if (status === 409) {
          offset = Number(data.uploadedBytes) || 0;
          task.uploadedBytes = offset;
          lastSpeedBytes = offset;
          lastSpeedTime = performance.now();
          emitTelemetry(false);
          chunkOk = true;
          break;
        }
        if (status < 200 || status >= 300) {
          throw new Error(data.error || `HTTP ${status}`);
        }

        offset = Number.isFinite(data.uploadedBytes) ? data.uploadedBytes : end;
        task.uploadedBytes = offset;
        const now = performance.now();
        const elapsedSec = (now - lastSpeedTime) / 1000;
        if (elapsedSec >= 0.35 || offset >= task.size) {
          task.speedBps = Math.max(0, (offset - lastSpeedBytes) / Math.max(0.05, elapsedSec));
          lastSpeedBytes = offset;
          lastSpeedTime = now;
        }
        emitTelemetry(false);
        chunkOk = true;
        break;
      } catch (err) {
        lastErr = err;
        const msg = err.message || '';
        if (stopRequested || paused || msg === '__PAUSED_OR_STOPPED__' || /登录已失效|磁盘空间不足/.test(msg)) {
          throw err;
        }
        if (attempt < MAX_RETRIES) {
          task.retryNote = `断点续传重连 ${attempt}/${MAX_RETRIES}...`;
          emitTelemetry(false);
          await sleep(retryDelay(attempt));
          try {
            const resync = await fetchJsonWithTimeout('/api/upload/init', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                zone: task.zone,
                fileName: task.name,
                fileSize: task.size,
                lastModified: task.lastModified || 0,
              }),
            });
            if (resync.res.ok && Number.isFinite(resync.data.uploadedBytes)) {
              offset = resync.data.uploadedBytes;
              task.uploadedBytes = offset;
              lastSpeedBytes = offset;
              lastSpeedTime = performance.now();
              chunkOk = true;
              break;
            }
          } catch {
            // ignore resync failure and retry
          }
        }
      }
    }
    if (!chunkOk) {
      throw lastErr || new Error('分片上传失败');
    }
  }

  await fetchJsonWithRetry(
    task,
    '/api/upload/complete',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId }),
    },
    '完成校验',
    FINALIZE_TIMEOUT_MS
  );
}

async function uploadSingleTask(task) {
  try {
    if (!task.file) {
      throw new Error('文件引用已释放，请重新选择该文件');
    }
    if (task.size <= DIRECT_UPLOAD_LIMIT) {
      await uploadDirectTask(task);
    } else {
      await uploadChunkedTask(task);
    }
    task.uploadedBytes = task.size;
    task.speedBps = 0;
    task.retryNote = '';
    task.status = 'done';
    task.hasFile = false;
    releaseTaskFile(task);
  } catch (err) {
    const msg = err.message || '未知错误';
    task.speedBps = 0;
    task.retryNote = '';
    if (paused && !stopRequested) {
      task.status = 'pending';
      if (task.size <= DIRECT_UPLOAD_LIMIT) task.uploadedBytes = 0;
      return;
    }
    if (stopRequested) {
      task.status = 'error';
      task.error = '已取消队列';
      task.hasFile = false;
      releaseTaskFile(task);
      return;
    }
    task.status = 'error';
    task.error = msg === '__PAUSED_OR_STOPPED__' ? '传输已中断' : msg;
  }
}

async function runQueue() {
  if (uploadingActive || paused) return;
  if (!queue.some((t) => t.status === 'pending')) return;

  uploadingActive = true;
  stopRequested = false;
  batchStartTime = performance.now();
  batchSpeedBps = 0;
  batchLastTime = batchStartTime;
  batchLastBytes = queue.reduce(
    (acc, t) => acc + (t.status === 'done' ? t.size : Math.min(t.size, t.uploadedBytes)),
    0
  );
  postMessage({ type: 'batch-started' });

  const running = new Set();
  const touchedZones = new Set();

  try {
    while (!stopRequested && !paused) {
      let nextTask;
      while ((nextTask = pickNextPendingTask(Array.from(running)))) {
        const task = nextTask;
        task.status = 'uploading';
        task.error = '';
        task.retryNote = '';
        touchedZones.add(task.zone);
        running.add(task);
        bumpStructure();
        emitTelemetry(false);
        task._promise = uploadSingleTask(task).finally(() => {
          running.delete(task);
          bumpStructure();
          emitTelemetry(false);
        });
      }
      if (running.size === 0) break;
      await Promise.race(Array.from(running).map((t) => t._promise));
    }

    if (running.size > 0) {
      await Promise.allSettled(Array.from(running).map((t) => t._promise));
    }

    if (stopRequested) {
      const releasedIds = [];
      for (const t of queue) {
        if (t.status === 'pending') {
          t.status = 'error';
          t.error = '已取消队列';
          t.hasFile = false;
          releaseTaskFile(t, releasedIds);
        }
      }
      if (releasedIds.length > 0) {
        postMessage({ type: 'release-handles', ids: releasedIds });
      }
      bumpStructure();
    }
  } finally {
    uploadingActive = false;
    bumpStructure();
    emitTelemetry(true);

    const doneCount = queue.filter((t) => t.status === 'done').length;
    const failedCount = queue.filter((t) => t.status === 'error').length;
    postMessage({
      type: 'batch-finished',
      zones: Array.from(touchedZones),
      doneCount,
      failedCount,
      paused,
      stopped: stopRequested,
    });
  }
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  switch (msg.type) {
    case 'init': {
      if (Number.isFinite(msg.defaultChunkSize) && msg.defaultChunkSize > 0) {
        defaultChunkSize = msg.defaultChunkSize;
      }
      break;
    }
    case 'enqueue': {
      const tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
      for (const t of tasks) {
        queue.push({
          id: t.id,
          zone: t.zone,
          file: t.file,
          hasFile: Boolean(t.file),
          name: t.name,
          size: Number(t.size) || 0,
          lastModified: Number(t.lastModified) || 0,
          status: 'pending',
          retryNote: '',
          uploadedBytes: 0,
          speedBps: 0,
          error: '',
          uploadId: '',
        });
      }
      paused = false;
      bumpStructure();
      emitTelemetry(true);
      runQueue();
      break;
    }
    case 'pause': {
      paused = true;
      for (const xhr of Array.from(activeXhrs)) {
        try { xhr.abort(); } catch {}
      }
      bumpStructure();
      emitTelemetry(true);
      break;
    }
    case 'resume': {
      paused = false;
      bumpStructure();
      emitTelemetry(true);
      runQueue();
      break;
    }
    case 'stop': {
      paused = false;
      stopRequested = true;
      for (const xhr of Array.from(activeXhrs)) {
        try { xhr.abort(); } catch {}
      }
      if (!uploadingActive) {
        const releasedIds = [];
        for (const t of queue) {
          if (t.status === 'pending') {
            t.status = 'error';
            t.error = '已取消队列';
            t.hasFile = false;
            releaseTaskFile(t, releasedIds);
          }
        }
        if (releasedIds.length > 0) {
          postMessage({ type: 'release-handles', ids: releasedIds });
        }
        bumpStructure();
        emitTelemetry(true);
      }
      break;
    }
    case 'retry-failed': {
      let retriable = 0;
      for (const t of queue) {
        if (t.status === 'error' && t.file) {
          t.status = 'pending';
          t.error = '';
          t.retryNote = '';
          retriable += 1;
        }
      }
      if (retriable === 0) {
        postMessage({ type: 'toast', level: 'error', message: '已取消的文件引用已释放，请重新选择文件上传' });
        return;
      }
      paused = false;
      bumpStructure();
      emitTelemetry(true);
      runQueue();
      break;
    }
    case 'clear-finished': {
      const kept = [];
      const releasedIds = [];
      for (const t of queue) {
        if (t.status === 'pending' || t.status === 'uploading') {
          kept.push(t);
        } else {
          t.hasFile = false;
          releaseTaskFile(t, releasedIds);
        }
      }
      if (releasedIds.length > 0) {
        postMessage({ type: 'release-handles', ids: releasedIds });
      }
      queue = kept;
      bumpStructure();
      emitTelemetry(true);
      break;
    }
    case 'online': {
      notifyOnline();
      break;
    }
    default:
      break;
  }
};
