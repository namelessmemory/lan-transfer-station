(() => {
  'use strict';

  const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;
  const FILE_PAGE_SIZE = 80;

  const state = {
    authenticated: false,
    isLocalhost: false,
    chunkSize: DEFAULT_CHUNK_SIZE,
    currentView: 'home', // 'home' | 'phone-to-pc' | 'pc-to-phone' | 'clipboard'
    stats: {
      phoneToPc: { count: 0, bytes: 0 },
      pcToPhone: { count: 0, bytes: 0 },
      tempBytes: 0,
      totalBytes: 0,
      freeDiskBytes: null,
    },
    files: {
      'phone-to-pc': [],
      'pc-to-phone': [],
    },
    fileLookup: new Map(), // path -> file object for current rendered zone
    filterKind: 'all', // 'all' | 'image' | 'video' | 'other'
    searchQuery: '',
    visibleFileLimit: FILE_PAGE_SIZE,
    notes: [],
    selectMode: false,
    selectedPaths: new Set(),
    showThumbnails: false,
    pendingFilesRefresh: false,
    network: null,
    selectedQrUrl: '',
    pinVisible: false,
    previewTarget: null,
    confirmCallback: null,
    eventSource: null,
    wakeLock: null,
    keepAwakeMedia: null,
    activePickers: new Set(),
    taskPickerMap: new Map(), // taskId -> pickerRef
    uploadCounter: 0,
    uploadWorker: null,
    uploadingActive: false,
    uploadPaused: false,
    latestTelemetry: null,
    pendingTelemetryRaf: 0,
    lastRenderedStructureVersion: -1,
    activeDomMap: new Map(), // task.id -> { itemEl, metaEl, fillEl }
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatTime(ms) {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${mo}-${da} ${hh}:${mm}`;
  }

  function formatEta(seconds) {
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return `${s} 秒`;
    if (s < 3600) {
      const m = Math.floor(s / 60);
      return `${m} 分 ${s % 60} 秒`;
    }
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h} 小时 ${m} 分`;
  }

  function toast(message, type = 'info') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        toast('已复制', 'success');
        return;
      } catch {
        // Fallback below
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    if (ok) toast('已复制', 'success');
    else toast('复制失败，请手动长按复制', 'error');
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
    });
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showLogin();
      throw new Error('登录已失效，请重新输入密码');
    }
    return res;
  }

  // --- Dual Keep-Awake (Wake Lock API + Pure-Offline HTTP Canvas Video Fallback) ---
  async function acquireKeepAwake() {
    $('keep-awake-badge').classList.remove('hidden');
    if ('wakeLock' in navigator && !state.wakeLock) {
      try {
        state.wakeLock = await navigator.wakeLock.request('screen');
        state.wakeLock.addEventListener('release', () => {
          state.wakeLock = null;
        });
      } catch {
        state.wakeLock = null;
      }
    }
    // On plain HTTP LAN (non-secure context), navigator.wakeLock is undefined on Android Chrome.
    // Playing a silent 2x2 1fps canvas stream prevents aggressive mobile tab throttling during 20GB uploads.
    if (!state.wakeLock && !state.keepAwakeMedia) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, 2, 2);
        }
        if (typeof canvas.captureStream === 'function') {
          const stream = canvas.captureStream(1);
          const video = document.createElement('video');
          video.muted = true;
          video.playsInline = true;
          video.loop = true;
          video.setAttribute('playsinline', '');
          video.style.position = 'fixed';
          video.style.width = '1px';
          video.style.height = '1px';
          video.style.opacity = '0.01';
          video.style.pointerEvents = 'none';
          video.style.bottom = '0';
          video.style.right = '0';
          video.srcObject = stream;
          document.body.appendChild(video);
          const playPromise = video.play();
          if (playPromise) await playPromise.catch(() => {});
          state.keepAwakeMedia = { video, stream };
        }
      } catch {
        state.keepAwakeMedia = null;
      }
    }
  }

  async function releaseKeepAwake() {
    $('keep-awake-badge').classList.add('hidden');
    if (state.wakeLock) {
      try {
        await state.wakeLock.release();
      } catch {}
      state.wakeLock = null;
    }
    if (state.keepAwakeMedia) {
      try {
        state.keepAwakeMedia.video.pause();
        state.keepAwakeMedia.video.srcObject = null;
        state.keepAwakeMedia.stream.getTracks().forEach((t) => t.stop());
        state.keepAwakeMedia.video.remove();
      } catch {}
      state.keepAwakeMedia = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.uploadingActive && !state.uploadPaused) {
      acquireKeepAwake();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.uploadingActive && !state.uploadPaused) {
      e.preventDefault();
      e.returnValue = '正在传输文件，离开页面将中断上传';
    }
  });

  // --- Modals ---
  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
    if (id === 'preview-modal') {
      const video = $('preview-body').querySelector('video');
      if (video) {
        video.pause();
        video.src = '';
      }
      $('preview-body').innerHTML = '';
      state.previewTarget = null;
    }
    if (id === 'confirm-modal') {
      state.confirmCallback = null;
    }
  }

  function showConfirm(title, message, onConfirm, okLabel = '确认删除') {
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok-btn').textContent = okLabel;
    state.confirmCallback = onConfirm;
    openModal('confirm-modal');
  }

  // --- Auth Flow ---
  function showLogin(errorText = '') {
    state.authenticated = false;
    closeEventStream();
    $('app').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    $('login-error').textContent = errorText;
    $('pin-input').value = '';
    setTimeout(() => $('pin-input').focus(), 60);
  }

  function showApp() {
    state.authenticated = true;
    $('login-screen').classList.add('hidden');
    $('app').classList.remove('hidden');
    $('logout-btn').classList.toggle('hidden', state.isLocalhost);
    $('shutdown-btn').classList.toggle('hidden', !state.isLocalhost);
    ensureUploadWorker();
    openEventStream();
    refreshAll();
  }

  async function checkAuthAndBoot() {
    try {
      const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
      const data = await res.json();
      state.isLocalhost = Boolean(data.isLocalhost);
      state.chunkSize = Number(data.chunkSize) || DEFAULT_CHUNK_SIZE;
      if (data.authenticated) {
        showApp();
      } else {
        showLogin();
      }
    } catch {
      showLogin('无法连接服务，请确认电脑端脚本正在运行');
    }
  }

  async function submitPinLogin(pin) {
    $('login-error').textContent = '';
    $('login-btn').disabled = true;
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        $('login-error').textContent = data.error || '密码不正确';
        $('pin-input').value = '';
        $('pin-input').focus();
        return;
      }
      await checkAuthAndBoot();
    } catch {
      $('login-error').textContent = '网络请求失败，请检查 Wi-Fi 连接';
    } finally {
      $('login-btn').disabled = false;
    }
  }

  // --- SSE Realtime Sync ---
  function setConnStatus(online) {
    const badge = $('conn-badge');
    badge.classList.toggle('offline', !online);
    $('conn-text').textContent = online ? '实时同步已连接' : '重连中...';
  }

  function openEventStream() {
    closeEventStream();
    const es = new EventSource('/api/events');
    state.eventSource = es;

    es.onopen = () => setConnStatus(true);
    es.onerror = () => setConnStatus(false);

    es.addEventListener('stats-changed', (ev) => {
      try {
        state.stats = JSON.parse(ev.data);
        renderStats();
      } catch {
        if (!state.uploadingActive) refreshStats();
      }
    });

    es.addEventListener('files-changed', (ev) => {
      if (state.uploadingActive) {
        state.pendingFilesRefresh = true;
        return;
      }
      let zone = 'all';
      try {
        zone = JSON.parse(ev.data).zone || 'all';
      } catch {
        zone = 'all';
      }
      if (zone === 'all' || zone === 'phone-to-pc') refreshFiles('phone-to-pc');
      if (zone === 'all' || zone === 'pc-to-phone') refreshFiles('pc-to-phone');
      refreshStats();
    });

    es.addEventListener('clipboard-changed', () => {
      if (!state.uploadingActive) refreshClipboard();
    });
  }

  function closeEventStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  }

  // --- Data Fetching ---
  async function refreshAll() {
    await Promise.all([
      refreshStats(),
      refreshFiles('phone-to-pc'),
      refreshFiles('pc-to-phone'),
      refreshClipboard(),
      refreshNetwork(),
    ]);
  }

  async function refreshStats() {
    try {
      const res = await apiFetch('/api/stats');
      if (!res.ok) return;
      state.stats = await res.json();
      renderStats();
    } catch {
      // ignore
    }
  }

  async function refreshFiles(zone) {
    try {
      const res = await apiFetch(`/api/files?zone=${encodeURIComponent(zone)}`);
      if (!res.ok) return;
      const data = await res.json();
      state.files[zone] = Array.isArray(data.files) ? data.files : [];
      if (state.currentView === zone) {
        const alive = new Set(state.files[zone].map((f) => f.path));
        for (const p of state.selectedPaths) {
          if (!alive.has(p)) state.selectedPaths.delete(p);
        }
        updateSelectionToolbar();
        renderZoneFiles();
      }
    } catch {
      // ignore
    }
  }

  async function refreshClipboard() {
    try {
      const res = await apiFetch('/api/clipboard');
      if (!res.ok) return;
      const data = await res.json();
      state.notes = Array.isArray(data.notes) ? data.notes : [];
      $('badge-clipboard').textContent = `${state.notes.length} 条`;
      if (state.currentView === 'clipboard') renderClipboard();
    } catch {
      // ignore
    }
  }

  async function refreshNetwork() {
    try {
      const res = await apiFetch('/api/network');
      if (!res.ok) return;
      const data = await res.json();
      state.network = data;
      if (typeof data.isLocalhost === 'boolean') {
        state.isLocalhost = data.isLocalhost;
      }
      if (!state.selectedQrUrl) {
        state.selectedQrUrl = data.recommendedUrl;
      } else {
        const stillValid =
          state.selectedQrUrl === data.mdnsUrl ||
          data.interfaces.some((i) => i.url === state.selectedQrUrl);
        if (!stillValid) state.selectedQrUrl = data.recommendedUrl;
      }
      renderNetworkUI();
      await loadQrSvg(state.selectedQrUrl);
    } catch {
      // ignore
    }
  }

  async function loadQrSvg(targetUrl) {
    if (!targetUrl) return;
    try {
      const res = await apiFetch(`/api/network/qr?url=${encodeURIComponent(targetUrl)}`);
      if (!res.ok) return;
      const svg = await res.text();
      if (svg.includes('<svg')) {
        $('home-qr-box').innerHTML = svg;
        $('modal-qr-box').innerHTML = svg;
      }
    } catch {
      // ignore
    }
  }

  // --- Rendering ---
  function renderStats() {
    const s = state.stats;
    const total = formatBytes(s.totalBytes);
    const freeSuffix = Number.isFinite(s.freeDiskBytes)
      ? ` · 可用 ${formatBytes(s.freeDiskBytes)}`
      : '';
    $('total-size-text').textContent = total;
    $('free-disk-text').textContent = freeSuffix;
    $('home-total-detail').textContent = `${total}${freeSuffix}`;
    $('badge-phone-to-pc').textContent = `${s.phoneToPc.count} 个 · ${formatBytes(s.phoneToPc.bytes)}`;
    $('badge-pc-to-phone').textContent = `${s.pcToPhone.count} 个 · ${formatBytes(s.pcToPhone.bytes)}`;

    if (state.currentView === 'phone-to-pc') {
      $('zone-stats-pill').textContent = `${s.phoneToPc.count} 个文件 · ${formatBytes(s.phoneToPc.bytes)}`;
    } else if (state.currentView === 'pc-to-phone') {
      $('zone-stats-pill').textContent = `${s.pcToPhone.count} 个文件 · ${formatBytes(s.pcToPhone.bytes)}`;
    }
  }

  function renderNetworkUI() {
    const net = state.network;
    if (!net) return;

    const showPcCard = Boolean(state.isLocalhost);
    $('pc-connect-card').classList.toggle('hidden', !showPcCard);
    $('open-folder-btn').classList.toggle('hidden', !showPcCard);
    $('export-folder-btn').classList.toggle('hidden', !showPcCard);
    $('bar-export-btn').classList.toggle('hidden', !showPcCard);

    const options = [];
    for (const item of net.interfaces) {
      options.push({ value: item.url, label: item.label });
    }
    options.push({ value: net.mdnsUrl, label: `主机名固定地址 (.local) - ${net.mdnsUrl}` });

    for (const selectId of ['nic-select', 'modal-nic-select']) {
      const sel = $(selectId);
      sel.innerHTML = '';
      for (const opt of options) {
        const el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        if (opt.value === state.selectedQrUrl) el.selected = true;
        sel.appendChild(el);
      }
    }

    $('connect-url-input').value = state.selectedQrUrl;
    $('modal-url-input').value = state.selectedQrUrl;

    if (showPcCard) {
      $('pc-pin-text').textContent = state.pinVisible ? (net.pin || '') : '••••••';
      $('toggle-pin-btn').textContent = state.pinVisible ? '隐藏' : '显示';
      $('pc-storage-text').textContent = net.storageDir || '';
    }
  }

  function navigate(view) {
    state.currentView = view;
    state.selectMode = false;
    state.selectedPaths.clear();
    state.visibleFileLimit = FILE_PAGE_SIZE;

    $('view-home').classList.toggle('hidden', view !== 'home');
    $('view-zone').classList.toggle('hidden', view !== 'phone-to-pc' && view !== 'pc-to-phone');
    $('view-clipboard').classList.toggle('hidden', view !== 'clipboard');

    if (view === 'phone-to-pc' || view === 'pc-to-phone') {
      const isPhone = view === 'phone-to-pc';
      $('zone-title').textContent = isPhone ? '手机发电脑' : '电脑发手机';
      $('zone-subtitle').textContent = isPhone
        ? '支持 100+ 原图与 100GB+ 4K/8K 视频同时上传（Web Worker 后台不卡顿），自动按日期建子目录。'
        : '拖入或上传要发给手机的大视频与照片，手机端支持断点续传单下或 ZIP64 打包下载。';
      $('open-folder-btn').classList.toggle('hidden', !state.isLocalhost);
      $('export-folder-btn').classList.toggle('hidden', !state.isLocalhost);
      $('bar-export-btn').classList.toggle('hidden', !state.isLocalhost);
      updateSelectionToolbar();
      renderStats();
      renderZoneFiles();
      renderUploadQueue();
      if (!state.uploadingActive) refreshFiles(view);
    } else if (view === 'clipboard') {
      renderClipboard();
      refreshClipboard();
    } else {
      renderStats();
    }

    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function getFilteredZoneFiles(zone) {
    const all = state.files[zone] || [];
    const kind = state.filterKind;
    const q = state.searchQuery.trim().toLowerCase();
    if (kind === 'all' && !q) return all;
    return all.filter((f) => {
      if (kind === 'image' && f.kind !== 'image') return false;
      if (kind === 'video' && f.kind !== 'video') return false;
      if (kind === 'other' && (f.kind === 'image' || f.kind === 'video')) return false;
      if (q && !f.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function updateSelectionToolbar() {
    const zone = state.currentView;
    const isFileZone = zone === 'phone-to-pc' || zone === 'pc-to-phone';
    const filtered = isFileZone ? getFilteredZoneFiles(zone) : [];
    const allFilteredSelected =
      filtered.length > 0 && filtered.every((f) => state.selectedPaths.has(f.path));

    const count = state.selectedPaths.size;
    let selectedBytes = 0;
    if (count > 0 && isFileZone) {
      for (const f of state.files[zone] || []) {
        if (state.selectedPaths.has(f.path)) selectedBytes += f.size;
      }
    }

    $('toggle-select-btn').textContent = state.selectMode ? '取消多选' : '多选';
    $('select-all-btn').textContent = allFilteredSelected ? '取消全选' : '全选';
    $('select-all-btn').disabled = filtered.length === 0;
    $('bar-select-all-btn').textContent = allFilteredSelected ? '取消全选' : '全选';

    $('delete-selected-btn').classList.toggle('hidden', count === 0);
    $('delete-selected-btn').textContent = `删除所选 (${count})`;
    $('bar-delete-btn').classList.toggle('hidden', count === 0);
    $('bar-delete-btn').textContent = `删除所选 (${count})`;

    $('zip-download-btn').textContent =
      count > 0 ? `打包下载 (${count})` : '打包下载 (.zip)';
    $('bar-zip-btn').textContent = count > 0 ? `打包 ZIP (${count})` : '打包 ZIP';

    const showExport = Boolean(state.isLocalhost);
    $('export-folder-btn').classList.toggle('hidden', !showExport);
    $('export-folder-btn').textContent = count > 0 ? `存入文件夹 (${count})` : '存入文件夹';
    $('bar-export-btn').classList.toggle('hidden', !showExport);
    $('bar-export-btn').textContent = count > 0 ? `存入指定文件夹 (${count})` : '存入全部到文件夹';

    const showBar = isFileZone && (state.selectMode || count > 0);
    $('selection-bar').classList.toggle('hidden', !showBar);
    $('selection-count-text').textContent = `已选 ${count} 个文件`;
    $('selection-size-text').textContent = `共 ${formatBytes(selectedBytes)}`;
  }

  function toggleSelectAllFiltered() {
    const zone = state.currentView;
    if (zone !== 'phone-to-pc' && zone !== 'pc-to-phone') return;
    const filtered = getFilteredZoneFiles(zone);
    if (filtered.length === 0) {
      toast('当前没有可选文件');
      return;
    }
    const allFilteredSelected = filtered.every((f) => state.selectedPaths.has(f.path));
    if (allFilteredSelected) {
      for (const f of filtered) state.selectedPaths.delete(f.path);
    } else {
      state.selectMode = true;
      for (const f of filtered) state.selectedPaths.add(f.path);
    }
    updateSelectionToolbar();
    renderZoneFiles();
  }

  const RECENT_FOLDERS_KEY = 'landrop_recent_folders';

  function loadRecentFolders() {
    try {
      const raw = localStorage.getItem(RECENT_FOLDERS_KEY);
      const list = JSON.parse(raw || '[]');
      return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : [];
    } catch {
      return [];
    }
  }

  function saveRecentFolder(dirPath) {
    const clean = String(dirPath || '').trim();
    if (!clean) return;
    const prev = loadRecentFolders().filter((x) => x.toLowerCase() !== clean.toLowerCase());
    const next = [clean, ...prev].slice(0, 6);
    try {
      localStorage.setItem(RECENT_FOLDERS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  }

  function renderRecentFolders() {
    const list = loadRecentFolders();
    const wrap = $('recent-folders-wrap');
    const box = $('recent-folders-list');
    if (list.length === 0) {
      wrap.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    const frag = document.createDocumentFragment();
    for (const dir of list) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'folder-chip';
      chip.title = dir;
      chip.textContent = dir;
      chip.addEventListener('click', () => {
        $('export-path-input').value = dir;
      });
      frag.appendChild(chip);
    }
    box.replaceChildren(frag);
  }

  function getExportTargetPaths() {
    const zone = state.currentView;
    if (zone !== 'phone-to-pc' && zone !== 'pc-to-phone') return [];
    if (state.selectedPaths.size > 0) {
      return Array.from(state.selectedPaths);
    }
    return getFilteredZoneFiles(zone).map((f) => f.path);
  }

  function openExportModal() {
    if (!state.isLocalhost) {
      toast('仅电脑本机支持存入本地文件夹', 'error');
      return;
    }
    const zone = state.currentView;
    const paths = getExportTargetPaths();
    if (paths.length === 0) {
      toast('当前没有可存入的文件');
      return;
    }
    const pathSet = new Set(paths);
    let totalBytes = 0;
    for (const f of state.files[zone] || []) {
      if (pathSet.has(f.path)) totalBytes += f.size;
    }
    const scopeLabel = state.selectedPaths.size > 0 ? '已选' : '当前列表全部';
    $('export-summary').textContent = `${scopeLabel} ${paths.length} 个文件 · 共 ${formatBytes(totalBytes)}`;

    const recent = loadRecentFolders();
    if (!$('export-path-input').value.trim() && recent.length > 0) {
      $('export-path-input').value = recent[0];
    }
    renderRecentFolders();
    openModal('export-modal');
    setTimeout(() => $('export-path-input').focus(), 40);
  }

  function createFileRow(zone, file) {
    const row = document.createElement('div');
    row.className = 'file-row';
    row.dataset.path = file.path;

    const rawUrl = `/api/files/raw?zone=${encodeURIComponent(zone)}&path=${encodeURIComponent(file.path)}`;
    const dlUrl = `${rawUrl}&download=1`;

    if (state.selectMode) {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'file-checkbox';
      cb.dataset.action = 'toggle-check';
      cb.checked = state.selectedPaths.has(file.path);
      row.appendChild(cb);
    }

    if (state.showThumbnails && file.kind === 'image' && !/\.heic$|\.heif$|\.dng$/i.test(file.name)) {
      const img = document.createElement('img');
      img.className = 'file-thumb';
      img.dataset.action = 'preview';
      img.src = rawUrl;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = file.name;
      row.appendChild(img);
    } else {
      const box = document.createElement('div');
      box.className = `file-icon-box ${file.kind}`;
      box.dataset.action = 'preview';
      if (file.kind === 'video') box.textContent = '▶';
      else if (file.kind === 'audio') box.textContent = '♪';
      else {
        const dot = file.name.lastIndexOf('.');
        const ext = dot > 0 ? file.name.slice(dot + 1, dot + 5).toUpperCase() : (file.kind === 'image' ? 'IMG' : 'FILE');
        box.textContent = ext;
        box.style.fontSize = '11px';
      }
      row.appendChild(box);
    }

    const info = document.createElement('div');
    info.className = 'file-info';
    info.dataset.action = 'row-tap';
    info.innerHTML = `<div class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
      <div class="file-meta">${escapeHtml(formatBytes(file.size))} · ${escapeHtml(formatTime(file.mtimeMs))}</div>`;
    row.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'file-actions';

    const previewBtn = document.createElement('button');
    previewBtn.className = 'btn btn-ghost btn-sm';
    previewBtn.type = 'button';
    previewBtn.dataset.action = 'preview';
    previewBtn.textContent = '预览';

    const dlLink = document.createElement('a');
    dlLink.className = 'btn btn-secondary btn-sm';
    dlLink.href = dlUrl;
    dlLink.download = file.name;
    dlLink.textContent = '下载';

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-danger-outline btn-sm';
    delBtn.type = 'button';
    delBtn.dataset.action = 'delete';
    delBtn.textContent = '删除';

    actions.append(previewBtn, dlLink, delBtn);
    row.appendChild(actions);

    return row;
  }

  function renderZoneFiles() {
    const zone = state.currentView;
    if (zone !== 'phone-to-pc' && zone !== 'pc-to-phone') return;
    const allFiles = state.files[zone] || [];
    const filtered = getFilteredZoneFiles(zone);
    const container = $('file-list-container');
    state.fileLookup.clear();
    for (const f of allFiles) state.fileLookup.set(f.path, f);

    // Update filter pill counts
    let imgCnt = 0;
    let vidCnt = 0;
    let othCnt = 0;
    for (const f of allFiles) {
      if (f.kind === 'image') imgCnt += 1;
      else if (f.kind === 'video') vidCnt += 1;
      else othCnt += 1;
    }
    document.querySelectorAll('#kind-filter-group .filter-pill').forEach((btn) => {
      const k = btn.dataset.kind;
      if (k === 'all') btn.textContent = `全部 (${allFiles.length})`;
      else if (k === 'image') btn.textContent = `图片 (${imgCnt})`;
      else if (k === 'video') btn.textContent = `视频 (${vidCnt})`;
      else if (k === 'other') btn.textContent = `音频/文档 (${othCnt})`;
      btn.classList.toggle('active', k === state.filterKind);
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent =
        allFiles.length === 0
          ? (zone === 'phone-to-pc'
              ? '这里还没有文件，点击上方按钮可一次选 100+ 原图与 20GB+ 视频上传。'
              : '这里还没有文件，拖入或上传要发给手机的文件吧。')
          : '没有符合当前筛选条件的文件。';
      container.replaceChildren(empty);
      return;
    }

    const visible = filtered.slice(0, state.visibleFileLimit);
    const remainingCount = filtered.length - visible.length;
    const frag = document.createDocumentFragment();

    if (zone === 'phone-to-pc') {
      const groups = new Map();
      for (const file of visible) {
        const key = file.dateFolder || '未分组';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(file);
      }
      const sortedKeys = Array.from(groups.keys()).sort((a, b) => b.localeCompare(a));
      for (const dateKey of sortedKeys) {
        const groupFiles = groups.get(dateKey);
        const groupBytes = groupFiles.reduce((acc, f) => acc + f.size, 0);
        const groupEl = document.createElement('div');
        groupEl.className = 'date-group';

        const header = document.createElement('div');
        header.className = 'date-group-header';
        const titleSpan = document.createElement('span');
        titleSpan.textContent = `📅 ${dateKey}（已展示 ${groupFiles.length} 个 · ${formatBytes(groupBytes)}）`;
        header.appendChild(titleSpan);

        const headerActions = document.createElement('div');
        headerActions.className = 'date-header-actions';

        const allDayPaths = allFiles.filter((f) => (f.dateFolder || '未分组') === dateKey).map((f) => f.path);
        const dayAllSelected = allDayPaths.length > 0 && allDayPaths.every((p) => state.selectedPaths.has(p));
        const selDayBtn = document.createElement('button');
        selDayBtn.className = 'link-btn';
        selDayBtn.type = 'button';
        selDayBtn.dataset.action = 'select-date-group';
        selDayBtn.dataset.date = dateKey;
        selDayBtn.textContent = dayAllSelected ? '取消当天' : '选当天';
        headerActions.appendChild(selDayBtn);

        if (state.isLocalhost && /^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
          const openBtn = document.createElement('button');
          openBtn.className = 'link-btn';
          openBtn.type = 'button';
          openBtn.dataset.action = 'open-date-dir';
          openBtn.dataset.date = dateKey;
          openBtn.textContent = '打开目录';
          headerActions.appendChild(openBtn);
        }

        header.appendChild(headerActions);

        groupEl.appendChild(header);
        for (const f of groupFiles) {
          groupEl.appendChild(createFileRow(zone, f));
        }
        frag.appendChild(groupEl);
      }
    } else {
      const groupEl = document.createElement('div');
      groupEl.className = 'date-group';
      for (const f of visible) {
        groupEl.appendChild(createFileRow(zone, f));
      }
      frag.appendChild(groupEl);
    }

    if (remainingCount > 0) {
      const wrap = document.createElement('div');
      wrap.className = 'load-more-wrap';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-sm';
      btn.dataset.action = 'load-more';
      btn.textContent = `展开更多文件（剩余 ${remainingCount} 个）`;
      wrap.appendChild(btn);
      frag.appendChild(wrap);
    }

    container.replaceChildren(frag);
  }

  function openPreview(zone, file) {
    state.previewTarget = { zone, file };
    const rawUrl = `/api/files/raw?zone=${encodeURIComponent(zone)}&path=${encodeURIComponent(file.path)}`;
    const dlUrl = `${rawUrl}&download=1`;

    $('preview-title').textContent = file.name;
    $('preview-meta').textContent = `${formatBytes(file.size)} · ${formatTime(file.mtimeMs)}`;
    $('preview-download-btn').href = dlUrl;
    $('preview-download-btn').download = file.name;

    const body = $('preview-body');
    body.innerHTML = '';

    if (file.kind === 'image') {
      const img = document.createElement('img');
      img.src = rawUrl;
      img.alt = file.name;
      img.onerror = () => {
        body.innerHTML = '<div class="preview-fallback">当前浏览器不支持直接预览该原图格式（如 HEIC/RAW），请点击下方「下载原文件」查看。</div>';
      };
      body.appendChild(img);
    } else if (file.kind === 'video') {
      const video = document.createElement('video');
      video.src = rawUrl;
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.onerror = () => {
        body.innerHTML = '<div class="preview-fallback">当前浏览器不支持直接播放此高规格视频编码，原文件已 100% 无损保存，请点击下方「下载原文件」。</div>';
      };
      body.appendChild(video);
    } else if (file.kind === 'audio') {
      const audio = document.createElement('audio');
      audio.src = rawUrl;
      audio.controls = true;
      audio.style.width = '100%';
      body.appendChild(audio);
    } else {
      body.innerHTML = '<div class="preview-fallback">该文件类型暂不支持网页直接预览，请点击下方「下载原文件」查看。</div>';
    }

    openModal('preview-modal');
  }

  // --- Safe Clipboard Rendering ---
  function appendTextWithLinks(container, text) {
    const urlRe = /(https?:\/\/[^\s]+)/g;
    let lastIndex = 0;
    let match;
    while ((match = urlRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const a = document.createElement('a');
      a.href = match[0];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = match[0];
      container.appendChild(a);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      container.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function renderClipboard() {
    const list = $('clipboard-list');
    list.innerHTML = '';
    if (state.notes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '还没有文字记录，在上方输入框发一条试试吧。';
      list.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const note of state.notes) {
      const card = document.createElement('div');
      card.className = 'clip-item';

      const textEl = document.createElement('div');
      textEl.className = 'clip-text';
      appendTextWithLinks(textEl, note.text);

      const foot = document.createElement('div');
      foot.className = 'clip-foot';
      const meta = document.createElement('span');
      meta.className = 'muted small';
      meta.textContent = `${note.device || '设备'} · ${formatTime(note.createdAt)}`;

      const actions = document.createElement('div');
      actions.className = 'clip-actions';

      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn btn-primary btn-sm';
      copyBtn.type = 'button';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', () => copyText(note.text));

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-danger-outline btn-sm';
      delBtn.type = 'button';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/clipboard?id=${encodeURIComponent(note.id)}`, { method: 'DELETE' });
          toast('已删除');
          refreshClipboard();
        } catch (err) {
          toast(err.message, 'error');
        }
      });

      actions.append(copyBtn, delBtn);
      foot.append(meta, actions);
      card.append(textEl, foot);
      frag.appendChild(card);
    }
    list.replaceChildren(frag);
  }

  // --- API Actions ---
  async function deleteFilesApi(zone, paths) {
    try {
      const res = await apiFetch('/api/files', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone, paths }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '删除失败');
      for (const p of paths) state.selectedPaths.delete(p);
      updateSelectionToolbar();
      toast(`已删除 ${data.deleted ?? paths.length} 个文件`, 'success');
      if (data.stats) {
        state.stats = data.stats;
        renderStats();
      }
      await refreshFiles(zone);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function clearZoneApi(zone) {
    try {
      const res = await apiFetch('/api/files/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '清空失败');
      state.selectedPaths.clear();
      state.selectMode = false;
      updateSelectionToolbar();
      if (data.stats) {
        state.stats = data.stats;
        renderStats();
      }
      await Promise.all([refreshFiles('phone-to-pc'), refreshFiles('pc-to-phone')]);
      toast(zone === 'all' ? '已清空全部中转文件，空间已释放' : '已清空本区文件，空间已释放', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function openLocalFolder(zone, dateFolder = '') {
    try {
      const res = await apiFetch('/api/system/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zone, dateFolder }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '打开失败');
      toast('已打开本地文件夹');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function triggerZipDownload(zone, paths) {
    $('zip-payload').value = JSON.stringify({ zone, paths });
    $('zip-form').submit();
    toast('开始流式打包 ZIP64 下载...');
  }

  // =========================================================================
  // v4.0 ULTRA — DEDICATED WEB WORKER UI BRIDGE
  // - 100% of upload transport, File.slice(), XHR, stall watchdog, and retries
  //   run inside public/upload-worker.js OFF the UI Main Thread.
  // - Main Thread ONLY receives 4 Hz coalesced telemetry and paints via rAF.
  // =========================================================================

  function releaseTaskPickerRef(taskId) {
    const ref = state.taskPickerMap.get(taskId);
    if (!ref) return;
    state.taskPickerMap.delete(taskId);
    ref.remaining -= 1;
    if (ref.remaining <= 0) {
      try { ref.el.remove(); } catch {}
      state.activePickers.delete(ref);
    }
  }

  function ensureUploadWorker() {
    if (state.uploadWorker) return state.uploadWorker;
    const worker = new Worker('/upload-worker.js?v=4.2');
    state.uploadWorker = worker;
    worker.postMessage({ type: 'init', defaultChunkSize: state.chunkSize || DEFAULT_CHUNK_SIZE });

    worker.onmessage = (ev) => {
      const msg = ev.data || {};
      switch (msg.type) {
        case 'telemetry': {
          state.latestTelemetry = msg;
          state.uploadingActive = Boolean(msg.uploadingActive);
          state.uploadPaused = Boolean(msg.paused);
          if (!state.pendingTelemetryRaf) {
            state.pendingTelemetryRaf = requestAnimationFrame(() => {
              state.pendingTelemetryRaf = 0;
              renderUploadQueue();
            });
          }
          break;
        }
        case 'batch-started': {
          state.uploadingActive = true;
          state.pendingFilesRefresh = false;
          acquireKeepAwake();
          break;
        }
        case 'batch-finished': {
          state.uploadingActive = false;
          state.uploadPaused = Boolean(msg.paused);
          releaseKeepAwake();
          if (msg.paused) {
            toast('已暂停传输，随时可点「继续上传」从断点恢复');
          } else if (msg.stopped) {
            toast('已取消剩余队列，已传完的文件已安全保留');
          } else if (msg.failedCount === 0 && msg.doneCount > 0) {
            toast(`全部 ${msg.doneCount} 个文件已原画质传输完成`, 'success');
          } else if (msg.failedCount > 0) {
            toast(`有 ${msg.failedCount} 个文件未完成，可点击「重试失败项」续传`, 'error');
          }
          const zones = new Set(Array.isArray(msg.zones) ? msg.zones : []);
          if (state.pendingFilesRefresh) {
            zones.add('phone-to-pc');
            zones.add('pc-to-phone');
            state.pendingFilesRefresh = false;
          }
          const refreshes = [refreshStats()];
          for (const z of zones) refreshes.push(refreshFiles(z));
          Promise.all(refreshes).catch(() => {});
          break;
        }
        case 'release-handles': {
          if (Array.isArray(msg.ids)) {
            for (const id of msg.ids) releaseTaskPickerRef(id);
          }
          break;
        }
        case 'auth-expired': {
          showLogin();
          break;
        }
        case 'toast': {
          toast(msg.message || '', msg.level || 'info');
          break;
        }
        default:
          break;
      }
    };

    worker.onerror = (err) => {
      console.error('[UploadWorker Error]', err);
      toast('后台传输线程异常，请刷新页面重试', 'error');
    };

    window.addEventListener('online', () => {
      worker.postMessage({ type: 'online' });
    });

    return worker;
  }

  function openPinnedFilePicker(accept) {
    const holder = $('picker-holder') || document.body;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (accept) input.accept = accept;
    input.addEventListener(
      'change',
      () => {
        const list = input.files ? Array.from(input.files) : [];
        if (list.length === 0) {
          input.remove();
          return;
        }
        const pickerRef = { el: input, remaining: list.length };
        state.activePickers.add(pickerRef);
        enqueueFiles(list, pickerRef);
      },
      { once: true }
    );
    const onWindowFocus = () => {
      setTimeout(() => {
        if (!input.files || input.files.length === 0) {
          try { input.remove(); } catch {}
        }
      }, 1500);
    };
    window.addEventListener('focus', onWindowFocus, { once: true });
    holder.appendChild(input);
    input.click();
  }

  function enqueueFiles(filesArray, pickerRef = null) {
    const zone = state.currentView;
    if (zone !== 'phone-to-pc' && zone !== 'pc-to-phone') return;
    const files = Array.from(filesArray || []);
    if (files.length === 0) return;

    const worker = ensureUploadWorker();
    const tasks = [];
    for (const file of files) {
      state.uploadCounter += 1;
      const id = state.uploadCounter;
      if (pickerRef) state.taskPickerMap.set(id, pickerRef);
      tasks.push({
        id,
        zone,
        file,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified || 0,
      });
    }
    worker.postMessage({ type: 'enqueue', tasks });
  }

  function formatTaskMetaText(task, isPaused) {
    if (task.status === 'done') {
      return `已完成 · ${formatBytes(task.size)}`;
    }
    if (task.status === 'error') {
      return `失败：${task.error}`;
    }
    if (task.status === 'pending') {
      if (task.uploadedBytes > 0) {
        const pct = Math.min(100, Math.round((task.uploadedBytes / Math.max(1, task.size)) * 100));
        return `${isPaused ? '已暂停' : '待续传'} · ${pct}% (${formatBytes(task.uploadedBytes)} / ${formatBytes(task.size)})`;
      }
      return isPaused ? '已暂停' : `等待中 · ${formatBytes(task.size)}`;
    }
    const pct = task.size === 0 ? 100 : Math.min(100, Math.round((task.uploadedBytes / task.size) * 100));
    if (task.retryNote) {
      return `${pct}% · ${task.retryNote}`;
    }
    const speedText = task.speedBps > 0 ? ` · ${formatBytes(task.speedBps)}/s` : '';
    return `${pct}% (${formatBytes(task.uploadedBytes)} / ${formatBytes(task.size)})${speedText}`;
  }

  function createQueueItemElement(task, isPaused) {
    const item = document.createElement('div');
    item.className = `queue-item ${task.status}${task.retryNote ? ' retrying' : ''}`;

    const ratio = task.status === 'done'
      ? 1
      : (task.size === 0 ? 1 : Math.min(1, task.uploadedBytes / task.size));

    const top = document.createElement('div');
    top.className = 'queue-item-top';
    const nameEl = document.createElement('span');
    nameEl.className = 'queue-name';
    nameEl.title = task.name;
    nameEl.textContent = task.name;
    const metaEl = document.createElement('span');
    metaEl.className = 'queue-meta';
    metaEl.textContent = formatTaskMetaText(task, isPaused);
    top.append(nameEl, metaEl);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    track.appendChild(fill);

    item.append(top, track);

    if (task.status === 'uploading') {
      state.activeDomMap.set(task.id, { itemEl: item, metaEl, fillEl: fill });
    }

    return item;
  }

  function renderUploadQueue() {
    const t = state.latestTelemetry;
    const panel = $('upload-queue-panel');
    const listEl = $('upload-queue-list');

    if (!t || t.totalCount === 0) {
      panel.classList.add('hidden');
      state.activeDomMap.clear();
      state.lastRenderedStructureVersion = -1;
      return;
    }
    panel.classList.remove('hidden');

    const hasRemaining = t.activeCount > 0 || t.pendingCount > 0;
    if (t.paused && hasRemaining) {
      $('queue-summary').textContent = `已暂停：已完成 ${t.doneCount} / ${t.totalCount}（待传 ${t.pendingCount + t.activeCount}）`;
    } else if (hasRemaining) {
      $('queue-summary').textContent = `总进度：已完成 ${t.doneCount} / ${t.totalCount}${t.failedCount ? `（失败 ${t.failedCount}）` : ''}`;
    } else if (t.failedCount > 0) {
      $('queue-summary').textContent = `传输结束：成功 ${t.doneCount} 个，失败 ${t.failedCount} 个`;
    } else {
      $('queue-summary').textContent = `全部传输完成：共 ${t.doneCount} 个原画质文件`;
    }

    const pauseBtn = $('pause-upload-btn');
    pauseBtn.classList.toggle('hidden', !hasRemaining);
    pauseBtn.textContent = t.paused ? '继续上传' : '暂停';
    $('stop-upload-btn').classList.toggle('hidden', !hasRemaining);
    $('retry-failed-btn').classList.toggle('hidden', t.failedCount === 0);

    // Overall GPU-composited progress bar
    const ratio = t.totalBytes === 0
      ? (t.doneCount === t.totalCount ? 1 : 0)
      : Math.min(1, t.uploadedBytes / t.totalBytes);
    $('overall-progress-fill').style.transform = `scaleX(${ratio.toFixed(4)})`;
    $('overall-bytes-text').textContent = `${formatBytes(t.uploadedBytes)} / ${formatBytes(t.totalBytes)}（${Math.round(ratio * 100)}%）`;

    if (t.paused) {
      $('overall-speed-text').textContent = '已暂停（点击「继续上传」从断点恢复）';
    } else if (t.activeCount > 0 && t.uploadingActive) {
      $('overall-speed-text').textContent = t.speedBps > 0
        ? `${formatBytes(t.speedBps)}/s · 预计剩余 ${formatEta(t.etaSec)}`
        : '测速中...';
    } else if (t.failedCount > 0) {
      $('overall-speed-text').textContent = `成功 ${t.doneCount} 个，失败 ${t.failedCount} 个`;
    } else {
      const avg = t.speedBps > 0 ? ` · 均速 ${formatBytes(t.speedBps)}/s` : '';
      $('overall-speed-text').textContent = `全部完成${avg}`;
    }

    // Rebuild queue list DOM ONLY when structureVersion changes (starts/finishes/fails)!
    if (t.structureVersion !== state.lastRenderedStructureVersion) {
      state.lastRenderedStructureVersion = t.structureVersion;
      state.activeDomMap.clear();

      const frag = document.createDocumentFragment();
      for (const item of t.activeItems) frag.appendChild(createQueueItemElement(item, t.paused));
      for (const item of t.errorItems) frag.appendChild(createQueueItemElement(item, t.paused));
      for (const item of t.pendingItems) frag.appendChild(createQueueItemElement(item, t.paused));
      if (t.hiddenPendingCount > 0) {
        const note = document.createElement('div');
        note.className = 'queue-more-note';
        note.textContent = `+ 其余 ${t.hiddenPendingCount} 项排队中（小图优先，大视频专线续传）`;
        frag.appendChild(note);
      }
      for (const item of t.doneItems) frag.appendChild(createQueueItemElement(item, t.paused));
      if (t.hiddenDoneCount > 0) {
        const note = document.createElement('div');
        note.className = 'queue-more-note';
        note.textContent = `+ 其余 ${t.hiddenDoneCount} 项已原画质落盘`;
        frag.appendChild(note);
      }
      listEl.replaceChildren(frag);
    } else {
      // In-place GPU transform + textContent update for active tasks ONLY (zero DOM churn!)
      for (const item of t.activeItems) {
        const refs = state.activeDomMap.get(item.id);
        if (!refs) continue;
        const itemRatio = item.size === 0 ? 1 : Math.min(1, item.uploadedBytes / item.size);
        refs.itemEl.classList.toggle('retrying', Boolean(item.retryNote));
        refs.metaEl.textContent = formatTaskMetaText(item, t.paused);
        refs.fillEl.style.transform = `scaleX(${itemRatio.toFixed(4)})`;
      }
    }
  }

  // --- Wire Events ---
  function bindEvents() {
    // Login
    $('login-form').addEventListener('submit', (e) => {
      e.preventDefault();
      submitPinLogin($('pin-input').value.trim());
    });
    $('pin-input').addEventListener('input', (e) => {
      const cleaned = e.target.value.replace(/\D/g, '').slice(0, 6);
      if (cleaned !== e.target.value) e.target.value = cleaned;
      if (cleaned.length === 6) {
        submitPinLogin(cleaned);
      }
    });

    // Topbar
    $('home-btn').addEventListener('click', () => navigate('home'));
    $('storage-pill').addEventListener('click', () => {
      const total = state.stats.totalBytes;
      if (total === 0) {
        toast('当前中转站非常干净，占用 0 B');
        return;
      }
      showConfirm(
        '一键清空全部中转文件',
        `确定要清空「手机发电脑」和「电脑发手机」中的全部文件（共 ${formatBytes(total)}）吗？请确认已保存到本机或手机相册。`,
        () => clearZoneApi('all'),
        '确认全部清空'
      );
    });
    $('qr-open-btn').addEventListener('click', async () => {
      await refreshNetwork();
      openModal('qr-modal');
    });
    $('shutdown-btn').addEventListener('click', () => {
      showConfirm(
        '停止速传站服务',
        '确定要彻底停止后台速传服务吗？关闭后不占任何内存，下次双击桌面图标即可重新启动。',
        async () => {
          try {
            const res = await apiFetch('/api/system/shutdown', { method: 'POST' });
            if (!res.ok) throw new Error('停止服务失败');
            closeEventStream();
            if (state.uploadWorker) {
              try { state.uploadWorker.terminate(); } catch {}
              state.uploadWorker = null;
            }
            $('app').innerHTML = `
              <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;">
                <div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px 28px;max-width:420px;box-shadow:0 4px 20px rgba(15,23,42,0.06);">
                  <div style="font-size:36px;margin-bottom:10px;">✓</div>
                  <h2 style="margin:0 0 8px;font-size:20px;">服务已安全停止</h2>
                  <p style="margin:0;color:#64748b;font-size:14px;">可直接关闭此网页标签；下次使用时双击桌面「局域网速传站」图标即可重新启动。</p>
                </div>
              </div>
            `;
          } catch (err) {
            toast(err.message || '停止服务失败', 'error');
          }
        },
        '确认停止'
      );
    });
    $('logout-btn').addEventListener('click', async () => {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      showLogin();
    });

    // Home cards
    document.querySelectorAll('.hub-card[data-nav]').forEach((card) => {
      card.addEventListener('click', () => navigate(card.dataset.nav));
    });
    $('zone-back-btn').addEventListener('click', () => navigate('home'));
    $('clip-back-btn').addEventListener('click', () => navigate('home'));

    // Network switcher
    const handleNicChange = async (url) => {
      state.selectedQrUrl = url;
      renderNetworkUI();
      await loadQrSvg(url);
    };
    $('nic-select').addEventListener('change', (e) => handleNicChange(e.target.value));
    $('modal-nic-select').addEventListener('change', (e) => handleNicChange(e.target.value));
    $('refresh-net-btn').addEventListener('click', async () => {
      await refreshNetwork();
      toast('已刷新本机网卡与 IP');
    });
    $('copy-url-btn').addEventListener('click', () => copyText($('connect-url-input').value));
    $('modal-copy-url-btn').addEventListener('click', () => copyText($('modal-url-input').value));
    $('toggle-pin-btn').addEventListener('click', () => {
      state.pinVisible = !state.pinVisible;
      renderNetworkUI();
    });
    $('home-open-storage-btn').addEventListener('click', () => openLocalFolder('all'));
    $('clear-all-btn').addEventListener('click', () => $('storage-pill').click());

    // Reference-counted Android-safe file pickers
    $('pick-raw-btn').addEventListener('click', () => openPinnedFilePicker(''));
    $('pick-media-btn').addEventListener('click', () => openPinnedFilePicker('image/*,video/*'));

    const dz = $('dropzone');
    ['dragenter', 'dragover'].forEach((evt) => {
      dz.addEventListener(evt, (e) => {
        e.preventDefault();
        dz.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      dz.addEventListener(evt, (e) => {
        e.preventDefault();
        dz.classList.remove('drag-over');
      });
    });
    dz.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files) {
        enqueueFiles(e.dataTransfer.files, null);
      }
    });

    // Queue controls delegated to background Web Worker
    $('pause-upload-btn').addEventListener('click', () => {
      const worker = ensureUploadWorker();
      worker.postMessage({ type: state.uploadPaused ? 'resume' : 'pause' });
    });

    $('stop-upload-btn').addEventListener('click', () => {
      const worker = ensureUploadWorker();
      worker.postMessage({ type: 'stop' });
    });

    $('retry-failed-btn').addEventListener('click', () => {
      const worker = ensureUploadWorker();
      worker.postMessage({ type: 'retry-failed' });
    });

    $('clear-queue-btn').addEventListener('click', () => {
      const worker = ensureUploadWorker();
      worker.postMessage({ type: 'clear-finished' });
    });

    // Filter & Search bar
    $('kind-filter-group').addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-pill');
      if (!btn) return;
      state.filterKind = btn.dataset.kind || 'all';
      state.visibleFileLimit = FILE_PAGE_SIZE;
      renderZoneFiles();
    });
    $('file-search-input').addEventListener('input', (e) => {
      state.searchQuery = e.target.value || '';
      state.visibleFileLimit = FILE_PAGE_SIZE;
      renderZoneFiles();
    });

    // Delegated File List Events (1 listener for 1,000+ rows!)
    $('file-list-container').addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;

      if (action === 'load-more') {
        state.visibleFileLimit += FILE_PAGE_SIZE;
        renderZoneFiles();
        return;
      }
      if (action === 'select-date-group') {
        const dateKey = actionEl.dataset.date || '';
        const zone = state.currentView;
        const dayPaths = (state.files[zone] || [])
          .filter((f) => (f.dateFolder || '未分组') === dateKey)
          .map((f) => f.path);
        const allSelected = dayPaths.length > 0 && dayPaths.every((p) => state.selectedPaths.has(p));
        if (allSelected) {
          for (const p of dayPaths) state.selectedPaths.delete(p);
        } else {
          state.selectMode = true;
          for (const p of dayPaths) state.selectedPaths.add(p);
        }
        updateSelectionToolbar();
        renderZoneFiles();
        return;
      }
      if (action === 'open-date-dir') {
        openLocalFolder(state.currentView, actionEl.dataset.date || '');
        return;
      }

      const row = actionEl.closest('.file-row');
      if (!row) return;
      const relPath = row.dataset.path;
      const file = state.fileLookup.get(relPath);
      if (!file) return;
      const zone = state.currentView;

      if (action === 'toggle-check') {
        if (actionEl.checked) state.selectedPaths.add(relPath);
        else state.selectedPaths.delete(relPath);
        updateSelectionToolbar();
        return;
      }
      if (action === 'row-tap') {
        if (state.selectMode) {
          if (state.selectedPaths.has(relPath)) state.selectedPaths.delete(relPath);
          else state.selectedPaths.add(relPath);
          const cb = row.querySelector('.file-checkbox');
          if (cb) cb.checked = state.selectedPaths.has(relPath);
          updateSelectionToolbar();
        } else {
          openPreview(zone, file);
        }
        return;
      }
      if (action === 'preview') {
        openPreview(zone, file);
        return;
      }
      if (action === 'delete') {
        showConfirm(
          '删除文件',
          `确定要彻底删除「${file.name}」（${formatBytes(file.size)}）吗？`,
          () => deleteFilesApi(zone, [file.path])
        );
      }
    });

    // Zone toolbar
    $('toggle-select-btn').addEventListener('click', () => {
      state.selectMode = !state.selectMode;
      if (!state.selectMode) state.selectedPaths.clear();
      updateSelectionToolbar();
      renderZoneFiles();
    });
    $('select-all-btn').addEventListener('click', toggleSelectAllFiltered);
    $('bar-select-all-btn').addEventListener('click', toggleSelectAllFiltered);
    $('bar-cancel-btn').addEventListener('click', () => {
      state.selectMode = false;
      state.selectedPaths.clear();
      updateSelectionToolbar();
      renderZoneFiles();
    });
    $('export-folder-btn').addEventListener('click', openExportModal);
    $('bar-export-btn').addEventListener('click', openExportModal);

    const handleZipClick = () => {
      const zone = state.currentView;
      const files = state.files[zone] || [];
      if (files.length === 0) {
        toast('当前分区没有可打包的文件');
        return;
      }
      const paths = state.selectedPaths.size > 0 ? Array.from(state.selectedPaths) : [];
      triggerZipDownload(zone, paths);
    };
    $('zip-download-btn').addEventListener('click', handleZipClick);
    $('bar-zip-btn').addEventListener('click', handleZipClick);

    const handleDeleteSelected = () => {
      const zone = state.currentView;
      const paths = Array.from(state.selectedPaths);
      if (paths.length === 0) return;
      showConfirm(
        '删除所选文件',
        `确定要彻底删除所选的 ${paths.length} 个文件吗？`,
        () => deleteFilesApi(zone, paths)
      );
    };
    $('delete-selected-btn').addEventListener('click', handleDeleteSelected);
    $('bar-delete-btn').addEventListener('click', handleDeleteSelected);

    // Export-to-folder modal events
    $('browse-folder-btn').addEventListener('click', async () => {
      const btn = $('browse-folder-btn');
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '正在选择...';
      try {
        const res = await apiFetch('/api/system/pick-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ initialDir: $('export-path-input').value.trim() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '打开文件夹选择器失败');
        if (!data.canceled && data.path) {
          $('export-path-input').value = data.path;
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });

    $('export-confirm-btn').addEventListener('click', async () => {
      const targetDir = $('export-path-input').value.trim();
      if (!targetDir) {
        toast('请输入或浏览选择目标文件夹路径', 'error');
        $('export-path-input').focus();
        return;
      }
      const zone = state.currentView;
      const paths = getExportTargetPaths();
      if (paths.length === 0) {
        toast('没有可存入的文件', 'error');
        closeModal('export-modal');
        return;
      }
      const modeInput = document.querySelector('input[name="export-mode"]:checked');
      const mode = modeInput ? modeInput.value : 'move';
      const keepDateFolder = $('export-keep-date').checked;
      const openAfter = $('export-open-after').checked;

      const btn = $('export-confirm-btn');
      btn.disabled = true;
      btn.textContent = mode === 'move' ? '正在移动...' : '正在复制...';
      try {
        const res = await apiFetch('/api/files/export-to-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ zone, paths, targetDir, mode, keepDateFolder, openAfter }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '存入失败');
        saveRecentFolder(data.targetDir || targetDir);
        closeModal('export-modal');
        if (mode === 'move') {
          state.selectedPaths.clear();
          state.selectMode = false;
        }
        if (data.stats) {
          state.stats = data.stats;
          renderStats();
        }
        await refreshFiles(zone);
        updateSelectionToolbar();
        const verb = mode === 'move' ? '移动' : '复制';
        toast(`已成功${verb} ${data.count} 个文件到 ${data.targetDir}`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '确认存入';
      }
    });
    $('toggle-thumbs-btn').addEventListener('click', () => {
      state.showThumbnails = !state.showThumbnails;
      $('toggle-thumbs-btn').textContent = state.showThumbnails ? '隐藏缩略图' : '显示缩略图';
      renderZoneFiles();
    });
    $('open-folder-btn').addEventListener('click', () => {
      openLocalFolder(state.currentView);
    });
    $('clear-zone-btn').addEventListener('click', () => {
      const zone = state.currentView;
      const info = zone === 'phone-to-pc' ? state.stats.phoneToPc : state.stats.pcToPhone;
      const label = zone === 'phone-to-pc' ? '手机发电脑' : '电脑发手机';
      showConfirm(
        `一键清空「${label}」`,
        `将彻底删除本区全部 ${info.count} 个文件（释放 ${formatBytes(info.bytes)}）及未完成的临时碎片。请确认已保存好需要的文件！`,
        () => clearZoneApi(zone),
        '确认清空本区'
      );
    });

    // Clipboard
    $('clipboard-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('clipboard-input');
      const text = input.value.trim();
      if (!text) return;
      try {
        const res = await apiFetch('/api/clipboard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            device: state.isLocalhost ? '电脑' : '手机',
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '发送失败');
        input.value = '';
        toast('已发送', 'success');
        refreshClipboard();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('clipboard-input').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        $('clipboard-form').requestSubmit();
      }
    });
    $('clear-clipboard-btn').addEventListener('click', () => {
      if (state.notes.length === 0) {
        toast('当前没有文字记录');
        return;
      }
      showConfirm(
        '清空文字记录',
        `确定要清空全部 ${state.notes.length} 条文字记录吗？`,
        async () => {
          try {
            await apiFetch('/api/clipboard/clear', { method: 'POST' });
            toast('已清空全部文字', 'success');
            refreshClipboard();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
        '确认清空'
      );
    });

    // Preview delete
    $('preview-delete-btn').addEventListener('click', () => {
      if (!state.previewTarget) return;
      const { zone, file } = state.previewTarget;
      closeModal('preview-modal');
      showConfirm(
        '删除文件',
        `确定要彻底删除「${file.name}」（${formatBytes(file.size)}）吗？`,
        () => deleteFilesApi(zone, [file.path])
      );
    });

    // Modal closers & confirm
    document.querySelectorAll('[data-close]').forEach((el) => {
      el.addEventListener('click', () => closeModal(el.dataset.close));
    });
    $('confirm-ok-btn').addEventListener('click', async () => {
      const cb = state.confirmCallback;
      closeModal('confirm-modal');
      if (typeof cb === 'function') await cb();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        ['confirm-modal', 'export-modal', 'qr-modal', 'preview-modal'].forEach((id) => {
          if (!$(id).classList.contains('hidden')) closeModal(id);
        });
      }
    });
  }

  bindEvents();
  checkAuthAndBoot();
})();
