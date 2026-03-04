'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────

const CONFIG_KEY      = 's3stream_config';
// Pre-signed URL lifetime. Requires the Cognito Unauth_Role's "Maximum session duration"
// to be set to at least this value in IAM (default is 1 h; raise it to 12 h there).
const PRESIGNED_TTL   = 43200; // 12 hours

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi']);

// Chromecast Default Media Receiver supports: MP4 (H.264/H.265), WebM (VP8/VP9), HLS.
// These extensions will trigger an in-app warning.
const CAST_UNSUPPORTED = new Set(['.mkv', '.avi', '.mov']);

// ─── State ────────────────────────────────────────────────────────────────────

let s3Client              = null;   // AWS.S3 instance
let appConfig             = null;   // { identityPoolId, bucket, prefix }
let currentVideo          = null;   // current S3 object { Key, Size, LastModified }
let currentPrefix         = '';     // folder currently being browsed
let castSession           = null;   // cast.framework.CastSession
let isCasting             = false;
let remotePlayer          = null;   // cast.framework.RemotePlayer
let remotePlayerController = null;  // cast.framework.RemotePlayerController
let isSeeking             = false;  // true while user is dragging the cast seek bar

// ─── Config: localStorage ─────────────────────────────────────────────────────

function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveConfig(cfg) {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
}

// ─── S3 Operations ────────────────────────────────────────────────────────────

function createS3Client(cfg) {
  // Region is the prefix of the Identity Pool ID (e.g. "us-east-1:xxxxxxxx-…")
  const region = cfg.identityPoolId.split(':')[0];
  AWS.config.region = region;
  AWS.config.credentials = new AWS.CognitoIdentityCredentials({
    IdentityPoolId: cfg.identityPoolId,
  });
  return new AWS.S3({ signatureVersion: 'v4' });
}

async function validateBucketAccess(client, bucket) {
  // Resolve Cognito temporary credentials before any S3 call.
  await new Promise((resolve, reject) => {
    AWS.config.credentials.get(err => err ? reject(err) : resolve());
  });
  await client.listObjectsV2({ Bucket: bucket, MaxKeys: 1 }).promise();
}

// List folders and videos at the given prefix level (one level deep only).
async function listCurrentLevel(prefix) {
  const result = { folders: [], videos: [] };
  let token;

  do {
    const params = {
      Bucket:    appConfig.bucket,
      Delimiter: '/',
      MaxKeys:   1000,
    };
    if (prefix) params.Prefix = prefix;
    if (token)  params.ContinuationToken = token;

    const resp = await s3Client.listObjectsV2(params).promise();

    for (const cp of resp.CommonPrefixes || []) {
      result.folders.push(cp.Prefix);
    }
    for (const obj of resp.Contents || []) {
      if (obj.Key === prefix) continue; // skip folder placeholder object
      if (VIDEO_EXTENSIONS.has(getExtension(obj.Key))) result.videos.push(obj);
    }

    token = resp.IsTruncated ? resp.NextContinuationToken : null;
  } while (token);

  result.folders.sort();
  result.videos.sort((a, b) => b.LastModified - a.LastModified);
  return result;
}

// Pre-signed URL — signed entirely client-side, no AWS call required.
// Chromecast streams directly from S3 using this URL with HTTP range requests.
function getPresignedUrl(key) {
  return s3Client.getSignedUrl('getObject', {
    Bucket:  appConfig.bucket,
    Key:     key,
    Expires: PRESIGNED_TTL,
  });
}

// ─── Navigation ───────────────────────────────────────────────────────────────

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));
  document.getElementById(id).classList.remove('hidden');
}

// ─── Setup Screen ─────────────────────────────────────────────────────────────

function populateSetupForm() {
  if (!appConfig) return;
  document.getElementById('identity-pool-id').value = appConfig.identityPoolId || '';
  document.getElementById('bucket').value            = appConfig.bucket         || '';
  document.getElementById('prefix').value            = appConfig.prefix         || '';
}

async function handleSetupSubmit(e) {
  e.preventDefault();

  const btn   = document.getElementById('connect-btn');
  const errEl = document.getElementById('setup-error');
  errEl.classList.add('hidden');
  btn.disabled    = true;
  btn.textContent = 'Connecting…';

  const cfg = {
    identityPoolId: document.getElementById('identity-pool-id').value.trim(),
    bucket:         document.getElementById('bucket').value.trim(),
    prefix:         document.getElementById('prefix').value.trim(),
  };

  try {
    const client = createS3Client(cfg);
    await validateBucketAccess(client, cfg.bucket);

    s3Client      = client;
    appConfig     = cfg;
    currentPrefix = cfg.prefix || '';
    saveConfig(cfg);

    document.getElementById('bucket-label').textContent = cfg.bucket;
    showScreen('library-screen');
    await loadLibrary();
  } catch (err) {
    errEl.textContent = `Connection failed: ${err.message}`;
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled    = false;
    btn.textContent = 'Connect';
  }
}

// ─── Library Screen ───────────────────────────────────────────────────────────

function navigateTo(prefix) {
  currentPrefix = prefix;
  loadLibrary();
}

function navigateUp() {
  const root = appConfig.prefix || '';
  if (currentPrefix === root) return;
  // Strip the last path segment: 'events/summer/italy/' → 'events/summer/'
  const trimmed = currentPrefix.replace(/\/$/, '');
  const parent  = trimmed.substring(0, trimmed.lastIndexOf('/') + 1);
  navigateTo(parent.length >= root.length ? parent : root);
}

function buildBreadcrumb(prefix) {
  const el   = document.getElementById('breadcrumb');
  const root = appConfig.prefix || '';

  el.innerHTML = '';

  const homeBtn = document.createElement('button');
  homeBtn.className   = 'crumb-btn';
  homeBtn.textContent = 'Home';
  homeBtn.addEventListener('click', () => navigateTo(root));
  el.appendChild(homeBtn);

  const relative = prefix.slice(root.length);
  const segments = relative.split('/').filter(Boolean);
  let accumulated = root;

  for (let i = 0; i < segments.length; i++) {
    accumulated += segments[i] + '/';

    const sep = document.createElement('span');
    sep.className   = 'crumb-sep';
    sep.textContent = '›';
    el.appendChild(sep);

    const btn = document.createElement('button');
    btn.className   = 'crumb-btn';
    btn.textContent = decodeURIComponent(segments[i]);
    if (i === segments.length - 1) btn.classList.add('crumb-current');
    const target = accumulated;
    btn.addEventListener('click', () => navigateTo(target));
    el.appendChild(btn);
  }

  // Show breadcrumb only when inside a subfolder
  el.classList.toggle('hidden', prefix === root);
}

async function loadLibrary() {
  const listEl    = document.getElementById('video-list');
  const loadingEl = document.getElementById('loading-indicator');
  const emptyEl   = document.getElementById('empty-state');

  listEl.innerHTML = '';
  loadingEl.classList.remove('hidden');
  loadingEl.textContent = 'Loading…';
  emptyEl.classList.add('hidden');

  buildBreadcrumb(currentPrefix);

  try {
    const { folders, videos } = await listCurrentLevel(currentPrefix);
    loadingEl.classList.add('hidden');

    if (folders.length === 0 && videos.length === 0) {
      emptyEl.classList.remove('hidden');
      return;
    }

    folders.forEach((folder, i) => listEl.appendChild(buildFolderListItem(folder, i)));
    for (const video of videos) {
      listEl.appendChild(buildVideoListItem(video));
    }
  } catch (err) {
    loadingEl.textContent = `Error: ${err.message}`;
  }
}

function getFolderName(prefix) {
  const parts = prefix.replace(/\/$/, '').split('/');
  try { return decodeURIComponent(parts[parts.length - 1]); }
  catch { return parts[parts.length - 1]; }
}

function buildFolderListItem(prefix, index = 0) {
  const colorClass = `fc-${index % 6}`;
  const li = document.createElement('li');
  li.className = `video-item folder-item ${colorClass}`;
  li.innerHTML = `
    <span class="folder-icon" aria-hidden="true">📁</span>
    <div class="video-info">
      <span class="video-name">${escapeHtml(getFolderName(prefix))}</span>
    </div>
    <span class="chevron" aria-hidden="true">›</span>
  `;
  li.addEventListener('click', () => navigateTo(prefix));
  return li;
}

function buildVideoListItem(video) {
  const ext         = getExtension(video.Key);
  const castLimited = CAST_UNSUPPORTED.has(ext);
  const name        = getFilename(video.Key);
  const meta        = `${formatSize(video.Size)} · ${formatDate(video.LastModified)}`
                    + (castLimited ? ' · ⚠ cast limited' : '');

  const li = document.createElement('li');
  li.className = 'video-item';
  li.innerHTML = `
    <div class="video-info">
      <span class="video-name">${escapeHtml(name)}</span>
      <span class="video-meta">${escapeHtml(meta)}</span>
    </div>
    <span class="play-icon" aria-hidden="true">▶</span>
  `;
  li.addEventListener('click', () => openPlayer(video));
  return li;
}

// ─── Player Screen ────────────────────────────────────────────────────────────

function openPlayer(video) {
  currentVideo = video;
  showScreen('player-screen');

  const filename = getFilename(video.Key);
  document.getElementById('video-title').textContent     = filename;
  document.getElementById('cast-video-title').textContent = filename;

  const ext = getExtension(video.Key);
  document.getElementById('format-warning')
    .classList.toggle('hidden', !CAST_UNSUPPORTED.has(ext));

  const url = getPresignedUrl(video.Key);

  if (isCasting && castSession) {
    loadMediaOnCast(url, filename, ext);
  } else {
    const videoEl = document.getElementById('video-player');
    videoEl.src = url;
    videoEl.load();
    // Autoplay — may be blocked by browser policy; that's fine, user taps play.
    videoEl.play().catch(() => {});
  }
}

function leavePlayer() {
  const videoEl = document.getElementById('video-player');
  videoEl.pause();
  videoEl.src = '';
  videoEl.load();
  currentVideo = null;
  showScreen('library-screen');
}

// ─── Cast Integration ─────────────────────────────────────────────────────────

function initCast() {
  window['__onGCastApiAvailable'] = (isAvailable) => {
    if (!isAvailable) return;

    const ctx = cast.framework.CastContext.getInstance();
    ctx.setOptions({
      receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
      autoJoinPolicy:        chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
    });

    ctx.addEventListener(
      cast.framework.CastContextEventType.SESSION_STATE_CHANGED,
      onSessionStateChanged,
    );

    ctx.addEventListener(
      cast.framework.CastContextEventType.CAST_STATE_CHANGED,
      () => updateCastButtons(),
    );

    // RemotePlayer tracks state across all sessions automatically.
    remotePlayer           = new cast.framework.RemotePlayer();
    remotePlayerController = new cast.framework.RemotePlayerController(remotePlayer);

    const { RemotePlayerEventType } = cast.framework;
    remotePlayerController.addEventListener(RemotePlayerEventType.IS_PAUSED_CHANGED,    updatePlayPauseBtn);
    remotePlayerController.addEventListener(RemotePlayerEventType.CURRENT_TIME_CHANGED, updateCastProgress);
    remotePlayerController.addEventListener(RemotePlayerEventType.DURATION_CHANGED,     updateCastProgress);

    // Reveal cast buttons now that the SDK is ready.
    updateCastButtons();
  };
}

function updatePlayPauseBtn() {
  const btn = document.getElementById('cast-play-pause');
  if (btn) btn.textContent = (remotePlayer && remotePlayer.isPaused) ? '▶' : '⏸';
}

function updateCastProgress() {
  if (isSeeking || !remotePlayer) return;
  const current  = remotePlayer.currentTime || 0;
  const duration = remotePlayer.duration    || 0;

  document.getElementById('cast-current-time').textContent = formatTime(current);
  document.getElementById('cast-duration').textContent     = formatTime(duration);

  const seekEl = document.getElementById('cast-seek');
  seekEl.max   = duration;
  seekEl.value = current;
}

function formatTime(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function updateCastButtons() {
  const connected = isCasting;
  ['cast-btn-library', 'cast-btn-player'].forEach(id => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.classList.toggle('cast-connected', connected);
    btn.title = connected ? 'Stop casting' : 'Cast to TV';
  });
}

function handleCastButtonClick() {
  if (typeof cast === 'undefined' || !cast.framework) {
    alert(
      'Google Cast is not available.\n\n' +
      '• Use Chrome (not Safari/Firefox)\n' +
      '• Disable ad blockers for this page (they can block gstatic.com)\n' +
      '• Make sure your Chromecast is on the same Wi-Fi network'
    );
    return;
  }
  if (isCasting && castSession) {
    stopCasting();
  } else {
    cast.framework.CastContext.getInstance().requestSession()
      .catch(err => {
        if (err !== 'CANCEL') console.error('Cast request failed:', err);
      });
  }
}

function onSessionStateChanged(event) {
  const { SessionState } = cast.framework;

  if (event.sessionState === SessionState.SESSION_STARTED ||
      event.sessionState === SessionState.SESSION_RESUMED) {
    castSession = cast.framework.CastContext.getInstance().getCurrentSession();
    isCasting   = true;
    updateCastUI(true);
    updateCastButtons();

    // If the player is already open, push current video to TV immediately.
    if (currentVideo) {
      const url = getPresignedUrl(currentVideo.Key);
      loadMediaOnCast(url, getFilename(currentVideo.Key), getExtension(currentVideo.Key));
    }

  } else if (event.sessionState === SessionState.SESSION_ENDED) {
    castSession = null;
    isCasting   = false;
    updateCastUI(false);
    updateCastButtons();
  }
}

function loadMediaOnCast(url, title, ext) {
  if (!castSession) return;

  const mediaInfo = new chrome.cast.media.MediaInfo(url, getContentType(ext));
  mediaInfo.metadata             = new chrome.cast.media.GenericMediaMetadata();
  mediaInfo.metadata.title       = title;
  mediaInfo.streamType           = chrome.cast.media.StreamType.BUFFERED;

  const request   = new chrome.cast.media.LoadRequest(mediaInfo);
  request.autoplay = true;

  castSession.loadMedia(request).then(
    () => {
      // Pause local playback — Chromecast is now streaming directly from S3.
      const videoEl = document.getElementById('video-player');
      videoEl.pause();
      videoEl.src = '';
    },
    (err) => {
      console.error('Chromecast load error:', JSON.stringify(err));
    },
  );
}

function updateCastUI(casting) {
  document.getElementById('cast-overlay').classList.toggle('hidden', !casting);
  document.getElementById('video-player').classList.toggle('hidden', casting);
}

function stopCasting() {
  if (castSession) {
    castSession.endSession(true);
  }
}

// ─── Content Type Map ─────────────────────────────────────────────────────────

function getContentType(ext) {
  const map = {
    '.mp4':  'video/mp4',
    '.m4v':  'video/mp4',
    '.mov':  'video/quicktime',
    '.webm': 'video/webm',
    '.mkv':  'video/x-matroska',
    '.avi':  'video/x-msvideo',
  };
  return map[ext] || 'video/mp4';
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function getExtension(key) {
  const i = key.lastIndexOf('.');
  return i >= 0 ? key.slice(i).toLowerCase() : '';
}

function getFilename(key) {
  // Decode percent-encoding (%20 → space, etc.) and take the last path segment.
  try {
    return decodeURIComponent(key.split('/').pop() || key);
  } catch {
    return key.split('/').pop() || key;
  }
}

function formatSize(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  return Math.round(bytes / 1e3) + ' KB';
}

function formatDate(date) {
  return new Date(date).toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
  });
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────

function init() {
  // Register Cast SDK callback before anything else.
  initCast();

  // Wire up all event listeners once.
  document.getElementById('setup-form')
    .addEventListener('submit', handleSetupSubmit);

  document.getElementById('back-btn')
    .addEventListener('click', leavePlayer);

  document.getElementById('settings-btn')
    .addEventListener('click', () => {
      populateSetupForm();
      showScreen('setup-screen');
    });

  document.getElementById('refresh-btn')
    .addEventListener('click', loadLibrary);

  document.getElementById('stop-cast-btn')
    .addEventListener('click', stopCasting);

  document.getElementById('cast-btn-library')
    .addEventListener('click', handleCastButtonClick);

  document.getElementById('cast-btn-player')
    .addEventListener('click', handleCastButtonClick);

  // Cast remote controls
  document.getElementById('cast-play-pause').addEventListener('click', () => {
    if (remotePlayerController) remotePlayerController.playOrPause();
  });

  document.getElementById('cast-skip-back').addEventListener('click', () => {
    if (!remotePlayer || !remotePlayerController) return;
    remotePlayer.currentTime = Math.max(0, remotePlayer.currentTime - 10);
    remotePlayerController.seek();
  });

  document.getElementById('cast-skip-fwd').addEventListener('click', () => {
    if (!remotePlayer || !remotePlayerController) return;
    remotePlayer.currentTime = Math.min(remotePlayer.duration || 0, remotePlayer.currentTime + 10);
    remotePlayerController.seek();
  });

  // While dragging: update time display only (don't seek yet)
  document.getElementById('cast-seek').addEventListener('input', () => {
    isSeeking = true;
    document.getElementById('cast-current-time').textContent =
      formatTime(Number(document.getElementById('cast-seek').value));
  });

  // On release: commit the seek
  document.getElementById('cast-seek').addEventListener('change', () => {
    if (remotePlayer && remotePlayerController) {
      remotePlayer.currentTime = Number(document.getElementById('cast-seek').value);
      remotePlayerController.seek();
    }
    isSeeking = false;
  });

  // Setup guide modal
  const backdrop = document.getElementById('guide-backdrop');
  document.getElementById('guide-btn').addEventListener('click', () => {
    backdrop.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  });
  const closeGuide = () => {
    backdrop.classList.add('hidden');
    document.body.style.overflow = '';
  };
  document.getElementById('guide-close').addEventListener('click', closeGuide);
  backdrop.addEventListener('click', e => { if (e.target === backdrop) closeGuide(); });

  // Decide starting screen based on stored config.
  appConfig = loadConfig();
  // Clear configs saved in the old IAM-key format.
  if (appConfig && !appConfig.identityPoolId) {
    appConfig = null;
    localStorage.removeItem(CONFIG_KEY);
  }

  if (appConfig) {
    populateSetupForm();
    document.getElementById('bucket-label').textContent = appConfig.bucket;
    try {
      s3Client      = createS3Client(appConfig);
      currentPrefix = appConfig.prefix || '';
      showScreen('library-screen');
      loadLibrary();
    } catch {
      // Bad stored config — fall through to setup.
      showScreen('setup-screen');
    }
  } else {
    showScreen('setup-screen');
  }
}

document.addEventListener('DOMContentLoaded', init);
