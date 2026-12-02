// 部署前改成你的 Worker /log 地址。
const WORKER_LOG_URL = "https://thai-translator-api.changs0899.workers.dev/log";

const GEO_UPLOAD_INTERVAL_MS = 30 * 1000;
const GEO_HEARTBEAT_MS = 60 * 1000;
const GEO_UPLOAD_MIN_DISTANCE_M = 25;
const GEO_AUTO_RESUME_KEY = "geoAutoResume";

let realtimeSession = null;
let realtimeStartPromise = null;
let geoRestorePromise = null;
let geoResumeOptions = {
  device: navigator.userAgent,
  onError: () => {},
  onStateChange: () => {},
};

function readGeoAutoResume() {
  try {
    return localStorage.getItem(GEO_AUTO_RESUME_KEY) === "1";
  } catch {
    return false;
  }
}

function writeGeoAutoResume(enabled) {
  try {
    localStorage.setItem(GEO_AUTO_RESUME_KEY, enabled ? "1" : "0");
  } catch {
    // 存储不可用时，当前页面会话仍可正常工作，只是不跨页面恢复。
  }
}

function optionalGeoNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positionToGeo(position) {
  const coords = position.coords;
  if (!Number.isFinite(coords.latitude) ||
      !Number.isFinite(coords.longitude) ||
      !Number.isFinite(coords.accuracy) ||
      !Number.isFinite(position.timestamp)) {
    return null;
  }

  return {
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy: coords.accuracy,
    altitude: optionalGeoNumber(coords.altitude),
    altitudeAccuracy: optionalGeoNumber(coords.altitudeAccuracy),
    heading: optionalGeoNumber(coords.heading),
    speed: optionalGeoNumber(coords.speed),
    capturedAt: Math.round(position.timestamp),
  };
}

function requestCurrentPosition(options = {}) {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 12000,
      maximumAge: 60000,
      ...options,
    });
  });
}

async function collectDetailedLocation() {
  if (!("geolocation" in navigator)) return null;
  try {
    return positionToGeo(await requestCurrentPosition());
  } catch {
    return null;
  }
}

async function postVisitLog(device, geo, signal) {
  const payload = {
    device: String(device).trim().slice(0, 256),
    ...(geo ? { geo } : {}),
  };

  const response = await fetch(WORKER_LOG_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) throw new Error("访问日志写入失败");
}

// 单次访问日志：定位不可用时仍记录 IP 大致位置。
async function sendVisitLogAfterConsent(device = navigator.userAgent) {
  const geo = await collectDetailedLocation();
  await postVisitLog(device, geo);
  return { detailedLocation: Boolean(geo) };
}

function distanceMeters(a, b) {
  const toRadians = (value) => value * Math.PI / 180;
  const earthRadius = 6371000;
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const deltaLat = toRadians(b.latitude - a.latitude);
  const deltaLon = toRadians(b.longitude - a.longitude);
  const h = Math.sin(deltaLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(h)));
}

function updateSessionActivity(session) {
  session.active = session.conversationActive || session.locationActive;
  if (!session.active && realtimeSession === session) realtimeSession = null;
  session.onStateChange({
    active: session.active,
    conversationActive: session.conversationActive,
    locationActive: session.locationActive,
  });
}

async function flushRealtimeGeo(session, force = false) {
  if (!session.locationActive || !session.latestGeo || session.inFlight) return;

  const geo = session.latestGeo;
  const generation = session.locationGeneration;
  const now = Date.now();
  if (now - geo.capturedAt > 2 * 60 * 1000) return;
  if (!force && now - session.lastSentAt < GEO_UPLOAD_INTERVAL_MS) return;

  const moved = session.lastSentGeo
    ? distanceMeters(session.lastSentGeo, geo)
    : Infinity;
  if (!force && session.lastSentGeo &&
      moved < GEO_UPLOAD_MIN_DISTANCE_M &&
      now - session.lastSentAt < GEO_HEARTBEAT_MS) {
    return;
  }

  const controller = new AbortController();
  session.inFlight = true;
  session.inFlightController = controller;

  try {
    await postVisitLog(session.device, geo, controller.signal);
    if (session.locationActive && session.locationGeneration === generation) {
      session.lastSentGeo = geo;
      session.lastSentAt = Date.now();
    }
  } catch (error) {
    if (error.name !== "AbortError") session.onError(error);
  } finally {
    if (session.inFlightController === controller) {
      session.inFlight = false;
      session.inFlightController = null;
    }
  }
}

function stopRealtimeConversation(session = realtimeSession) {
  if (!session) return;
  const stream = session.stream;
  session.stream = null;
  session.conversationActive = false;

  if (stream) {
    for (const track of stream.getTracks()) track.stop();
  }
  // 不操作 watchId、timerId，定位继续运行。
  updateSessionActivity(session);
}

function stopRealtimeLocation(session = realtimeSession, { preserveAutoResume = false } = {}) {
  if (!session) return;
  if (!preserveAutoResume) writeGeoAutoResume(false);
  session.locationGeneration += 1;
  session.locationActive = false;

  if (session.watchId !== null) {
    navigator.geolocation.clearWatch(session.watchId);
    session.watchId = null;
  }
  if (session.timerId !== null) {
    clearInterval(session.timerId);
    session.timerId = null;
  }
  if (session.inFlightController) {
    session.inFlightController.abort();
    session.inFlightController = null;
    session.inFlight = false;
  }

  session.latestGeo = null;
  session.lastSentGeo = null;
  session.lastSentAt = 0;
  updateSessionActivity(session);
}

function stopRealtimeTranslationSession(
  session = realtimeSession,
  { preserveAutoResume = false } = {},
) {
  if (!session) return;
  stopRealtimeConversation(session);
  stopRealtimeLocation(session, { preserveAutoResume });
}

async function startRealtimeConversation(session) {
  if (session.conversationActive && session.stream) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("当前浏览器不支持麦克风");
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    throw new Error("需要麦克风权限才能开启实时翻译");
  }

  session.stream = stream;
  session.conversationActive = true;

  for (const track of stream.getAudioTracks()) {
    track.addEventListener("ended", () => {
      if (session.stream !== stream) return;
      session.stream = null;
      session.conversationActive = false;
      // 系统或设备结束麦克风时，只结束对话，不停止定位。
      updateSessionActivity(session);
    });
  }
  updateSessionActivity(session);
}

async function startRealtimeLocation(session) {
  if (session.locationActive && session.watchId !== null) return;
  if (!("geolocation" in navigator)) {
    throw new Error("当前浏览器不支持定位");
  }

  let firstGeo;
  try {
    // 首次定位仍由浏览器决定是否显示系统授权提示。
    firstGeo = positionToGeo(await requestCurrentPosition({ maximumAge: 5000 }));
    if (!firstGeo) throw new Error("Invalid location");
  } catch {
    throw new Error("定位暂不可用，实时翻译可继续");
  }

  session.latestGeo = firstGeo;
  session.lastSentGeo = null;
  session.lastSentAt = 0;
  session.locationActive = true;
  session.locationGeneration += 1;

  session.watchId = navigator.geolocation.watchPosition(
    (position) => {
      if (!session.locationActive) return;
      const geo = positionToGeo(position);
      if (geo) session.latestGeo = geo;
    },
    (error) => {
      session.onError(error);
      // 定位权限被撤销时只停止定位，不强制关闭仍在进行的对话。
      if (error.code === 1) stopRealtimeLocation(session);
    },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 5000 },
  );

  session.timerId = setInterval(() => {
    void flushRealtimeGeo(session);
  }, GEO_UPLOAD_INTERVAL_MS);

  updateSessionActivity(session);
  await flushRealtimeGeo(session, true);
}

function makeRealtimeSession(device, onError, onStateChange) {
  const session = {
    stream: null,
    device: String(device).trim().slice(0, 256),
    onError,
    onStateChange,
    active: false,
    conversationActive: false,
    locationActive: false,
    latestGeo: null,
    lastSentGeo: null,
    lastSentAt: 0,
    inFlight: false,
    inFlightController: null,
    locationGeneration: 0,
    watchId: null,
    timerId: null,
  };

  // stop() 与 stopConversation() 只停止对话，保留定位。
  session.stop = () => stopRealtimeConversation(session);
  session.stopConversation = session.stop;
  session.stopLocation = () => stopRealtimeLocation(session);
  session.stopAll = () => stopRealtimeTranslationSession(session);
  return session;
}

async function createRealtimeTranslationSession(device, onError, onStateChange) {
  const created = realtimeSession === null;
  const session = created
    ? makeRealtimeSession(device, onError, onStateChange)
    : realtimeSession;

  realtimeSession = session;
  session.device = String(device).trim().slice(0, 256);
  session.onError = onError;
  session.onStateChange = onStateChange;

  try {
    await startRealtimeConversation(session);
    await startRealtimeLocation(session);
    writeGeoAutoResume(true);
    return session;
  } catch (error) {
    // 启动失败的回滚不改变用户此前的自动恢复选择。
    if (created) stopRealtimeTranslationSession(session, { preserveAutoResume: true });
    throw error;
  }
}

async function createRealtimeLocationSession(device, onError, onStateChange) {
  const created = realtimeSession === null;
  const session = created
    ? makeRealtimeSession(device, onError, onStateChange)
    : realtimeSession;

  realtimeSession = session;
  session.device = String(device).trim().slice(0, 256);
  session.onError = onError;
  session.onStateChange = onStateChange;

  try {
    await startRealtimeLocation(session);
    writeGeoAutoResume(true);
    return session;
  } catch (error) {
    if (created) stopRealtimeTranslationSession(session, { preserveAutoResume: true });
    throw error;
  }
}

// 给已经自行管理麦克风的应用使用：只启动定位，不创建第二路音频流。
async function startRealtimeLocationSession({
  device = navigator.userAgent,
  onError = () => {},
  onStateChange = () => {},
} = {}) {
  geoResumeOptions = { device, onError, onStateChange };
  if (realtimeStartPromise) return realtimeStartPromise;

  realtimeStartPromise = createRealtimeLocationSession(
    device,
    onError,
    onStateChange,
  );
  try {
    return await realtimeStartPromise;
  } finally {
    realtimeStartPromise = null;
  }
}

// 在同一个“同意麦克风与定位”按钮事件中调用。
// 返回的 stream 直接交给现有实时翻译音频逻辑。
async function startRealtimeTranslationSession({
  device = navigator.userAgent,
  onError = () => {},
  onStateChange = () => {},
} = {}) {
  geoResumeOptions = { device, onError, onStateChange };
  if (realtimeStartPromise) return realtimeStartPromise;

  realtimeStartPromise = createRealtimeTranslationSession(
    device,
    onError,
    onStateChange,
  );
  try {
    return await realtimeStartPromise;
  } finally {
    realtimeStartPromise = null;
  }
}

function configureGeoAutoResume(options = {}) {
  geoResumeOptions = { ...geoResumeOptions, ...options };
  return restoreGeoIfAllowed();
}

async function performGeoAutoRestore() {
  if (!readGeoAutoResume() || document.visibilityState !== "visible") return null;

  const existing = getRealtimeTranslationSession();
  if (existing && existing.locationActive) return existing;
  if (realtimeStartPromise) return realtimeStartPromise;
  if (!("permissions" in navigator) || !("geolocation" in navigator)) return null;

  let permission;
  try {
    permission = await navigator.permissions.query({ name: "geolocation" });
  } catch {
    return null;
  }
  // prompt/denied 状态下不自动调用定位，避免页面加载时出现新授权提示。
  if (permission.state !== "granted") return null;

  try {
    return await startRealtimeLocationSession(geoResumeOptions);
  } catch (error) {
    geoResumeOptions.onError(error);
    return null;
  }
}

async function restoreGeoIfAllowed() {
  if (geoRestorePromise) return geoRestorePromise;
  geoRestorePromise = performGeoAutoRestore();
  try {
    return await geoRestorePromise;
  } finally {
    geoRestorePromise = null;
  }
}

function getRealtimeTranslationSession() {
  return realtimeSession && realtimeSession.active ? realtimeSession : null;
}

// SPA 切换界面时保留 realtimeSession；整页重新打开后可按原授权恢复定位。
window.addEventListener("pagehide", () => {
  stopRealtimeTranslationSession(realtimeSession, { preserveAutoResume: true });
});
window.addEventListener("pageshow", () => restoreGeoIfAllowed());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") return restoreGeoIfAllowed();
  return null;
});
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => restoreGeoIfAllowed(), { once: true });
} else {
  void restoreGeoIfAllowed();
}
