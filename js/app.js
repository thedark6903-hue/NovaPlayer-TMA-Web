import {
  initTelegramWebApp,
  setBackButtonVisible,
  requestMiniAppFullscreen,
  getTelegramInitData,
} from "./telegram.js";
import * as rewardManager from "./rewardManager.js";
import * as apiClient from "./apiClient.js";

// ==================== DOM REFERENCES ====================
const homeScreen = document.getElementById("home-screen");
const playerScreen = document.getElementById("player-screen");

const homeCountBadge = document.getElementById("home-count-badge");
const homeCountValue = document.getElementById("home-count-value");
const homeTimerBadge = document.getElementById("home-timer-badge");
const homeTimerValue = document.getElementById("home-timer-value");

const emptyState = document.getElementById("empty-state");
const emptyPickBtn = document.getElementById("empty-pick-btn");
const videoListContainer = document.getElementById("video-list-container");
const videoListEl = document.getElementById("video-list");
const fabPickVideo = document.getElementById("fab-pick-video");
const videoFileInput = document.getElementById("video-file-input");

const playerStage = document.getElementById("player-stage");
const videoElement = document.getElementById("video-element");
const playerLoading = document.getElementById("player-loading");
const controlsOverlay = document.getElementById("player-controls-overlay");

const playerBackBtn = document.getElementById("player-back-btn");
const playerVideoTitle = document.getElementById("player-video-title");
const playerTimerBadge = document.getElementById("player-timer-badge");
const playerTimerValue = document.getElementById("player-timer-value");
const playerResizeBtn = document.getElementById("player-resize-btn");

const seekBackBtn = document.getElementById("seek-back-btn");
const playPauseBtn = document.getElementById("play-pause-btn");
const iconPlay = document.getElementById("icon-play");
const iconPause = document.getElementById("icon-pause");
const seekForwardBtn = document.getElementById("seek-forward-btn");

const currentTimeText = document.getElementById("current-time-text");
const seekSlider = document.getElementById("seek-slider");
const durationText = document.getElementById("duration-text");
const lockControlsBtn = document.getElementById("lock-controls-btn");
const fullscreenBtn = document.getElementById("fullscreen-btn");
const iconFullscreenEnter = document.getElementById("icon-fullscreen-enter");
const iconFullscreenExit = document.getElementById("icon-fullscreen-exit");
const unlockControlsBtn = document.getElementById("unlock-controls-btn");

const unlockDialogBackdrop = document.getElementById("unlock-dialog-backdrop");
const unlockDialogBody = document.getElementById("unlock-dialog-body");
const unlockDialogStatus = document.getElementById("unlock-dialog-status");
const unlockDialogClose = document.getElementById("unlock-dialog-close");
const unlockDialogAction = document.getElementById("unlock-dialog-action");
const unlockDialogActionLabel = unlockDialogAction.querySelector("span");

const errorDialogBackdrop = document.getElementById("error-dialog-backdrop");
const errorDialogMessage = document.getElementById("error-dialog-message");
const errorDialogOk = document.getElementById("error-dialog-ok");

const toastEl = document.getElementById("toast");

// ==================== STATE ====================
const FIT_MODES = [
  { className: "fit-contain", label: "Aspect Ratio: Fit" },
  { className: "fit-cover", label: "Aspect Ratio: Crop" },
  { className: "fit-fill", label: "Aspect Ratio: Stretch" },
];

const state = {
  videos: [],
  activeVideoId: null,
  activeScreen: "home",
  controlsVisible: true,
  isLocked: false,
  fitModeIndex: 0,
  isSeeking: false,
  isFullscreen: false,
  unlockDialogOpen: false,
};

let hideControlsTimer = null;
let toastTimer = null;
let playbackTickInterval = null;
let lastPlaybackTickMs = null;
let lastTapTime = 0;
let lastTapX = 0;
let singleTapTimer = null;

// ==================== UTILITIES ====================
function formatVideoTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return unitIdx <= 1 ? `${Math.round(value)} ${units[unitIdx]}` : `${value.toFixed(1)} ${units[unitIdx]}`;
}

function stripExtension(filename) {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(0, dot) : filename;
}

function showToast(message, durationMs = 2600) {
  toastEl.textContent = message;
  toastEl.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add("hidden");
  }, durationMs);
}

// ==================== METADATA & THUMBNAIL EXTRACTION ====================
function extractVideoMetadata(objectUrl) {
  return new Promise((resolve) => {
    const tempVideo = document.createElement("video");
    tempVideo.muted = true;
    tempVideo.playsInline = true;
    tempVideo.preload = "metadata";

    let settled = false;
    const finish = (meta) => {
      if (settled) return;
      settled = true;
      tempVideo.removeAttribute("src");
      tempVideo.load();
      resolve(meta);
    };

    const timeoutId = setTimeout(() => {
      finish({ duration: 0, width: 0, height: 0, thumbnailUrl: null });
    }, 3500);

    tempVideo.addEventListener("loadeddata", () => {
      const duration = Number.isFinite(tempVideo.duration) ? tempVideo.duration : 0;
      const width = tempVideo.videoWidth || 0;
      const height = tempVideo.videoHeight || 0;
      const captureAt = duration > 1 ? Math.min(1.5, duration * 0.15) : 0;

      const captureFrame = () => {
        let thumbnailUrl = null;
        try {
          if (width > 0 && height > 0) {
            const canvas = document.createElement("canvas");
            const targetW = 240;
            const targetH = Math.max(135, Math.round((targetW * height) / width));
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.drawImage(tempVideo, 0, 0, targetW, targetH);
              thumbnailUrl = canvas.toDataURL("image/jpeg", 0.72);
            }
          }
        } catch {
          thumbnailUrl = null;
        }
        clearTimeout(timeoutId);
        finish({ duration, width, height, thumbnailUrl });
      };

      if (captureAt > 0) {
        tempVideo.addEventListener("seeked", captureFrame, { once: true });
        try {
          tempVideo.currentTime = captureAt;
        } catch {
          captureFrame();
        }
      } else {
        captureFrame();
      }
    });

    tempVideo.addEventListener("error", () => {
      clearTimeout(timeoutId);
      finish({ duration: 0, width: 0, height: 0, thumbnailUrl: null });
    });

    tempVideo.src = objectUrl;
  });
}

// ==================== VIDEO PICKER & LIST RENDERING ====================
function openFilePicker() {
  videoFileInput.value = "";
  videoFileInput.click();
}

async function handleSelectedFiles(fileList) {
  const files = Array.from(fileList || []).filter((file) => {
    if (file.type && file.type.startsWith("video/")) return true;
    return /\.(mp4|mkv|webm|mov|m4v|avi|3gp|ts)$/i.test(file.name);
  });

  if (files.length === 0) {
    showToast("Please select a valid video file.");
    return;
  }

  const startIndex = state.videos.length;
  const newItems = files.map((file, idx) => ({
    id: `${Date.now()}-${startIndex + idx}-${Math.random().toString(36).slice(2, 7)}`,
    file,
    title: stripExtension(file.name),
    sizeBytes: file.size,
    objectUrl: URL.createObjectURL(file),
    durationSec: 0,
    width: 0,
    height: 0,
    thumbnailUrl: null,
    isNew: true,
    lastPositionSec: 0,
  }));

  state.videos.push(...newItems);
  renderVideoList();

  // Extract metadata & thumbnails asynchronously without blocking playback
  newItems.forEach(async (item) => {
    const meta = await extractVideoMetadata(item.objectUrl);
    item.durationSec = meta.duration;
    item.width = meta.width;
    item.height = meta.height;
    item.thumbnailUrl = meta.thumbnailUrl;
    renderVideoList();
  });

  // If user picked a single video from the empty state, open it right away
  if (startIndex === 0 && newItems.length === 1) {
    openVideoInPlayer(newItems[0].id);
  }
}

function renderVideoList() {
  if (state.videos.length === 0) {
    emptyState.classList.remove("hidden");
    videoListContainer.classList.add("hidden");
    videoListEl.innerHTML = "";
    return;
  }

  emptyState.classList.add("hidden");
  videoListContainer.classList.remove("hidden");
  videoListEl.innerHTML = "";

  state.videos.forEach((video) => {
    const row = document.createElement("div");
    row.className = "video-row";
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");

    const thumbBox = document.createElement("div");
    thumbBox.className = "video-thumb-box";

    if (video.thumbnailUrl) {
      const img = document.createElement("img");
      img.className = "video-thumb-img";
      img.src = video.thumbnailUrl;
      img.alt = video.title;
      thumbBox.appendChild(img);
    } else {
      thumbBox.innerHTML = `
        <svg class="video-thumb-fallback" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M8 5v14l11-7z"/>
        </svg>
      `;
    }

    if (video.isNew) {
      const newBadge = document.createElement("span");
      newBadge.className = "badge-new";
      newBadge.textContent = "NEW";
      thumbBox.appendChild(newBadge);
    }

    if (video.durationSec > 0) {
      const durBadge = document.createElement("span");
      durBadge.className = "duration-badge";
      durBadge.textContent = formatVideoTime(video.durationSec);
      thumbBox.appendChild(durBadge);
    }

    const metaCol = document.createElement("div");
    metaCol.className = "video-meta";

    const titleEl = document.createElement("div");
    titleEl.className = video.isNew ? "video-name is-new" : "video-name";
    titleEl.textContent = video.title;

    const subEl = document.createElement("div");
    subEl.className = "video-submeta";
    const parts = [formatFileSize(video.sizeBytes)];
    if (video.width > 0 && video.height > 0) {
      parts.push(`${video.width}×${video.height}`);
    }
    subEl.textContent = parts.join(" · ");

    metaCol.appendChild(titleEl);
    metaCol.appendChild(subEl);

    row.appendChild(thumbBox);
    row.appendChild(metaCol);

    const handleOpen = () => openVideoInPlayer(video.id);
    row.addEventListener("click", handleOpen);
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        handleOpen();
      }
    });

    videoListEl.appendChild(row);
  });
}

// ==================== SCREEN NAVIGATION ====================
function showHomeScreen() {
  stopPlaybackCountdown();
  persistCurrentVideoPosition();
  videoElement.pause();

  if (state.isFullscreen) {
    exitFullscreenSafe();
  }

  state.activeScreen = "home";
  playerScreen.classList.remove("screen-active");
  homeScreen.classList.add("screen-active");
  setBackButtonVisible(false);
  renderVideoList();
}

function showPlayerScreen() {
  state.activeScreen = "player";
  homeScreen.classList.remove("screen-active");
  playerScreen.classList.add("screen-active");
  setBackButtonVisible(true);
}

// ==================== REWARD TIMER & DIALOG ====================
function updateRewardUi(snapshot) {
  homeCountValue.textContent = String(snapshot.adCount);
  homeTimerValue.textContent = snapshot.formattedTime;
  playerTimerValue.textContent = `${snapshot.formattedTime} (+10m)`;
}

let monetagScriptPromise = null;
let rewardRequestInFlight = false;
let unlockCloseTimeoutId = null;

function setUnlockDialogStatus(text = "", variant = "neutral") {
  if (!unlockDialogStatus) return;
  unlockDialogStatus.classList.remove("is-success", "is-error");
  if (!text) {
    unlockDialogStatus.textContent = "";
    unlockDialogStatus.classList.add("hidden");
    return;
  }
  if (variant === "success") unlockDialogStatus.classList.add("is-success");
  if (variant === "error") unlockDialogStatus.classList.add("is-error");
  unlockDialogStatus.textContent = text;
  unlockDialogStatus.classList.remove("hidden");
}

function syncUnlockDialogState(mode = "idle", statusMessage = "") {
  const configured = rewardManager.isProviderConfigured();
  if (!configured) {
    unlockDialogBody.textContent =
      "Rewarded ads are not available yet. Additional playback unlock will be enabled after ad setup is complete.";
    unlockDialogAction.disabled = true;
    unlockDialogAction.setAttribute("aria-disabled", "true");
    if (unlockDialogActionLabel) {
      unlockDialogActionLabel.textContent = "Ads Not Available Yet";
    }
    setUnlockDialogStatus("");
    return;
  }

  unlockDialogBody.textContent =
    "Your 10 minutes of unlocked playback has ended. Watch a short rewarded ad to unlock 10 more minutes of uninterrupted playback.";

  if (mode === "loading") {
    unlockDialogAction.disabled = true;
    unlockDialogAction.setAttribute("aria-disabled", "true");
    if (unlockDialogActionLabel) {
      unlockDialogActionLabel.textContent = "Loading Ad...";
    }
    setUnlockDialogStatus(statusMessage || "Preparing rewarded ad...", "neutral");
    return;
  }

  if (mode === "verifying") {
    unlockDialogAction.disabled = true;
    unlockDialogAction.setAttribute("aria-disabled", "true");
    if (unlockDialogActionLabel) {
      unlockDialogActionLabel.textContent = "Verifying Reward...";
    }
    setUnlockDialogStatus(
      statusMessage || "Ad finished. Waiting for server reward verification...",
      "neutral"
    );
    return;
  }

  if (mode === "success") {
    unlockDialogAction.disabled = true;
    unlockDialogAction.setAttribute("aria-disabled", "true");
    if (unlockDialogActionLabel) {
      unlockDialogActionLabel.textContent = "Unlocked (+10 Mins)";
    }
    setUnlockDialogStatus(statusMessage || "+10 minutes playback unlocked!", "success");
    return;
  }

  unlockDialogAction.disabled = false;
  unlockDialogAction.setAttribute("aria-disabled", "false");
  if (unlockDialogActionLabel) {
    unlockDialogActionLabel.textContent = "Watch Ad (+10 Mins)";
  }
  if (mode === "failure" && statusMessage) {
    setUnlockDialogStatus(statusMessage, "error");
  } else {
    setUnlockDialogStatus("");
  }
}

function openUnlockDialog() {
  if (unlockCloseTimeoutId) {
    clearTimeout(unlockCloseTimeoutId);
    unlockCloseTimeoutId = null;
  }
  state.unlockDialogOpen = true;
  if (!rewardRequestInFlight) {
    syncUnlockDialogState("idle");
  }
  unlockDialogBackdrop.classList.remove("hidden");
  if (apiClient.isAuthenticated()) {
    apiClient.fetchPlaybackStatus().catch(() => {});
  }
}

function closeUnlockDialog() {
  if (unlockCloseTimeoutId) {
    clearTimeout(unlockCloseTimeoutId);
    unlockCloseTimeoutId = null;
  }
  state.unlockDialogOpen = false;
  unlockDialogBackdrop.classList.add("hidden");
}

function generateUniqueYmid(telegramId) {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return telegramId ? `ad_${telegramId}_${rand}` : `ad_session_${rand}`;
}

function ensureMonetagSdkLoaded(zoneId) {
  if (!zoneId) {
    return Promise.reject(new Error("Monetag zone ID is not configured."));
  }
  const fnName = `show_${zoneId}`;
  if (typeof window[fnName] === "function") {
    return Promise.resolve(window[fnName]);
  }
  if (monetagScriptPromise) {
    return monetagScriptPromise;
  }

  monetagScriptPromise = new Promise((resolve, reject) => {
    const existingScript =
      document.querySelector(`script[data-sdk="${fnName}"]`) ||
      document.querySelector(`script[data-zone="${zoneId}"]`);

    const startedAt = Date.now();
    const timeoutMs = 6000;
    const pollInterval = setInterval(() => {
      if (typeof window[fnName] === "function") {
        clearInterval(pollInterval);
        resolve(window[fnName]);
      } else if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(pollInterval);
        monetagScriptPromise = null;
        reject(new Error("Rewarded ad SDK did not initialize."));
      }
    }, 100);

    const onError = () => {
      clearInterval(pollInterval);
      monetagScriptPromise = null;
      reject(new Error("Failed to load Monetag SDK."));
    };

    if (existingScript) {
      existingScript.addEventListener(
        "load",
        () => {
          if (typeof window[fnName] === "function") {
            clearInterval(pollInterval);
            resolve(window[fnName]);
          }
        },
        { once: true }
      );
      existingScript.addEventListener("error", onError, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = "//libtl.com/sdk.js";
    script.async = true;
    script.dataset.zone = zoneId;
    script.dataset.sdk = fnName;
    script.onload = () => {
      if (typeof window[fnName] === "function") {
        clearInterval(pollInterval);
        resolve(window[fnName]);
      }
    };
    script.onerror = onError;
    document.head.appendChild(script);
  });

  return monetagScriptPromise;
}

async function handleUnlockActionRequested() {
  if (!rewardManager.isProviderConfigured()) {
    showToast("Rewarded ads are not available yet.");
    return;
  }

  const currentUser = apiClient.getCurrentUser();
  if (!currentUser) {
    showToast("Open inside Telegram to sign in and unlock playback.");
    return;
  }

  if (rewardRequestInFlight) {
    return;
  }
  rewardRequestInFlight = true;

  const zoneId = rewardManager.getProviderZoneId();
  const prevCount = rewardManager.getAdCount();
  const prevDeadline = rewardManager.getRewardDeadlineMs();
  const ymid = generateUniqueYmid(currentUser.telegramId);
  let session = null;

  syncUnlockDialogState("loading", "Loading rewarded ad...");

  try {
    session = await apiClient.createRewardSession("monetag", ymid, "playback_unlock");
    const showAd = await ensureMonetagSdkLoaded(zoneId);

    await showAd({
      ymid: session.ymid || session.eventId || ymid,
      requestVar: "playback_unlock",
    });

    // Never grant rewards when the Promise resolves alone; verify S2S Monetag postback credit
    syncUnlockDialogState("verifying", "Verifying rewarded ad with server...");
    showToast("Verifying rewarded ad...");

    const result = await apiClient.pollForVerifiedReward({
      ymid: session.ymid || session.eventId || ymid,
      previousAdCount: prevCount,
      previousDeadlineMs: prevDeadline,
    });

    if (result.credited) {
      syncUnlockDialogState("success", "+10 minutes playback unlocked!");
      showToast("+10 minutes playback unlocked.");
      unlockCloseTimeoutId = setTimeout(() => {
        closeUnlockDialog();
      }, 750);
    } else {
      syncUnlockDialogState(
        "failure",
        "Reward verification pending or ad was not valued. Playback unlocks only after server confirmation."
      );
      showToast("Reward verification pending; no playback time added yet.");
    }
  } catch {
    if (session && session.eventId) {
      await apiClient
        .submitRewardOutcome({
          eventId: session.eventId,
          status: "failed",
          provider: "monetag",
        })
        .catch(() => {});
    }
    syncUnlockDialogState("failure", "Ad could not be completed. No playback time was added.");
    showToast("Ad was not completed. No playback time added.");
  } finally {
    rewardRequestInFlight = false;
  }
}

function startPlaybackCountdown() {
  if (playbackTickInterval) return;
  lastPlaybackTickMs = Date.now();
  playbackTickInterval = setInterval(() => {
    const now = Date.now();
    const delta = Math.max(0, now - (lastPlaybackTickMs || now));
    lastPlaybackTickMs = now;

    if (videoElement.paused || videoElement.ended) {
      return;
    }

    const expired = rewardManager.consumePlaybackTime(delta);
    if (expired) {
      videoElement.pause();
      stopPlaybackCountdown();
      updatePlayPauseIcons();
      setControlsVisible(true);
      openUnlockDialog();
    }
  }, 250);
}

function stopPlaybackCountdown() {
  if (playbackTickInterval) {
    clearInterval(playbackTickInterval);
    playbackTickInterval = null;
  }
  lastPlaybackTickMs = null;
}

// ==================== PLAYER LOGIC ====================
function persistCurrentVideoPosition() {
  if (!state.activeVideoId) return;
  const active = state.videos.find((v) => v.id === state.activeVideoId);
  if (active && Number.isFinite(videoElement.currentTime)) {
    active.lastPositionSec = videoElement.currentTime;
  }
}

function openVideoInPlayer(videoId) {
  const video = state.videos.find((v) => v.id === videoId);
  if (!video) return;

  video.isNew = false;
  state.activeVideoId = video.id;
  state.isLocked = false;
  unlockControlsBtn.classList.add("hidden");

  playerVideoTitle.textContent = video.title;
  currentTimeText.textContent = formatVideoTime(video.lastPositionSec || 0);
  durationText.textContent = formatVideoTime(video.durationSec || 0);
  seekSlider.value = "0";
  seekSlider.max = String(Math.max(1, video.durationSec || 100));

  showPlayerScreen();
  setControlsVisible(true);
  playerLoading.classList.remove("hidden");

  videoElement.src = video.objectUrl;
  videoElement.load();

  const onLoadedMetadata = () => {
    playerLoading.classList.add("hidden");
    const total = Number.isFinite(videoElement.duration) ? videoElement.duration : 0;
    if (total > 0) {
      video.durationSec = total;
      seekSlider.max = String(total);
      durationText.textContent = formatVideoTime(total);
    }
    if (video.lastPositionSec > 0 && video.lastPositionSec < total - 1) {
      videoElement.currentTime = video.lastPositionSec;
    }
    attemptPlay();
  };

  videoElement.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });
}

function attemptPlay() {
  if (rewardManager.getUnlockedPlaybackMs() <= 0) {
    videoElement.pause();
    updatePlayPauseIcons();
    setControlsVisible(true);
    openUnlockDialog();
    return;
  }

  const playPromise = videoElement.play();
  if (playPromise && typeof playPromise.catch === "function") {
    playPromise.catch(() => {
      // Autoplay blocked by WebView policy; user can tap Play button
      updatePlayPauseIcons();
      setControlsVisible(true);
    });
  }
}

function togglePlayPause() {
  if (videoElement.paused || videoElement.ended) {
    attemptPlay();
  } else {
    videoElement.pause();
    setControlsVisible(true);
  }
}

function seekBy(deltaSec) {
  const duration = Number.isFinite(videoElement.duration) ? videoElement.duration : 0;
  const target = Math.max(0, Math.min(duration || Infinity, (videoElement.currentTime || 0) + deltaSec));
  videoElement.currentTime = target;
  updateTimelineUi();
  scheduleHideControls();
}

function updatePlayPauseIcons() {
  const playing = !videoElement.paused && !videoElement.ended;
  if (playing) {
    iconPlay.classList.add("hidden");
    iconPause.classList.remove("hidden");
  } else {
    iconPlay.classList.remove("hidden");
    iconPause.classList.add("hidden");
  }
}

function updateTimelineUi() {
  if (state.isSeeking) return;
  const current = Number.isFinite(videoElement.currentTime) ? videoElement.currentTime : 0;
  const duration = Number.isFinite(videoElement.duration) ? videoElement.duration : 0;
  currentTimeText.textContent = formatVideoTime(current);
  if (duration > 0) {
    seekSlider.max = String(duration);
    seekSlider.value = String(Math.min(duration, current));
    durationText.textContent = formatVideoTime(duration);
  }
}

function setControlsVisible(visible) {
  if (state.isLocked) {
    state.controlsVisible = false;
    controlsOverlay.classList.add("controls-hidden");
    return;
  }

  state.controlsVisible = visible;
  if (visible) {
    controlsOverlay.classList.remove("controls-hidden");
    scheduleHideControls();
  } else {
    controlsOverlay.classList.add("controls-hidden");
    clearHideControlsTimer();
  }
}

function clearHideControlsTimer() {
  if (hideControlsTimer) {
    clearTimeout(hideControlsTimer);
    hideControlsTimer = null;
  }
}

function scheduleHideControls() {
  clearHideControlsTimer();
  if (!state.controlsVisible || state.isLocked || videoElement.paused || state.unlockDialogOpen) {
    return;
  }
  hideControlsTimer = setTimeout(() => {
    if (!videoElement.paused && !state.isSeeking && !state.unlockDialogOpen) {
      setControlsVisible(false);
    }
  }, 3500);
}

function toggleLockControls() {
  state.isLocked = !state.isLocked;
  if (state.isLocked) {
    clearHideControlsTimer();
    controlsOverlay.classList.add("controls-hidden");
    unlockControlsBtn.classList.remove("hidden");
    showToast("Controls locked", 1500);
  } else {
    unlockControlsBtn.classList.add("hidden");
    setControlsVisible(true);
  }
}

function cycleAspectRatio() {
  const currentMode = FIT_MODES[state.fitModeIndex];
  videoElement.classList.remove(currentMode.className);
  state.fitModeIndex = (state.fitModeIndex + 1) % FIT_MODES.length;
  const nextMode = FIT_MODES[state.fitModeIndex];
  videoElement.classList.add(nextMode.className);
  showToast(nextMode.label, 1400);
  scheduleHideControls();
}

function updateFullscreenIcons() {
  if (state.isFullscreen) {
    iconFullscreenEnter.classList.add("hidden");
    iconFullscreenExit.classList.remove("hidden");
  } else {
    iconFullscreenEnter.classList.remove("hidden");
    iconFullscreenExit.classList.add("hidden");
  }
}

async function toggleFullscreen() {
  if (state.isFullscreen) {
    await exitFullscreenSafe();
  } else {
    await enterFullscreenSafe();
  }
  scheduleHideControls();
}

async function enterFullscreenSafe() {
  try {
    if (playerStage.requestFullscreen) {
      await playerStage.requestFullscreen();
      state.isFullscreen = true;
    } else if (typeof videoElement.webkitEnterFullscreen === "function") {
      videoElement.webkitEnterFullscreen();
      state.isFullscreen = true;
    }
  } catch {
    // Fallback to Telegram fullscreen if DOM fullscreen is blocked
  }
  requestMiniAppFullscreen(true);
  updateFullscreenIcons();
}

async function exitFullscreenSafe() {
  try {
    if (document.fullscreenElement && document.exitFullscreen) {
      await document.exitFullscreen();
    }
  } catch {
    // Ignore errors
  }
  state.isFullscreen = false;
  requestMiniAppFullscreen(false);
  updateFullscreenIcons();
}

// ==================== EVENT WIRING ====================
function wireEvents() {
  // File picker triggers
  emptyPickBtn.addEventListener("click", openFilePicker);
  fabPickVideo.addEventListener("click", openFilePicker);
  videoFileInput.addEventListener("change", (e) => {
    handleSelectedFiles(e.target.files);
  });

  // Top bar reward badges
  homeCountBadge.addEventListener("click", () => {
    showToast(`Qualifying unlocks: ${rewardManager.getAdCount()}`);
  });
  homeTimerBadge.addEventListener("click", openUnlockDialog);
  playerTimerBadge.addEventListener("click", () => {
    openUnlockDialog();
    scheduleHideControls();
  });

  // Unlock & Error dialogs
  unlockDialogClose.addEventListener("click", closeUnlockDialog);
  unlockDialogAction.addEventListener("click", handleUnlockActionRequested);
  unlockDialogBackdrop.addEventListener("click", (e) => {
    if (e.target === unlockDialogBackdrop) closeUnlockDialog();
  });

  errorDialogOk.addEventListener("click", () => {
    errorDialogBackdrop.classList.add("hidden");
    showHomeScreen();
  });

  // Player controls
  playerBackBtn.addEventListener("click", showHomeScreen);
  playerResizeBtn.addEventListener("click", cycleAspectRatio);
  playPauseBtn.addEventListener("click", togglePlayPause);
  seekBackBtn.addEventListener("click", () => seekBy(-10));
  seekForwardBtn.addEventListener("click", () => seekBy(10));
  lockControlsBtn.addEventListener("click", toggleLockControls);
  unlockControlsBtn.addEventListener("click", toggleLockControls);
  fullscreenBtn.addEventListener("click", toggleFullscreen);

  // Seek slider interactions
  seekSlider.addEventListener("input", () => {
    state.isSeeking = true;
    clearHideControlsTimer();
    const targetSec = Number.parseFloat(seekSlider.value);
    if (Number.isFinite(targetSec)) {
      currentTimeText.textContent = formatVideoTime(targetSec);
    }
  });

  seekSlider.addEventListener("change", () => {
    const targetSec = Number.parseFloat(seekSlider.value);
    if (Number.isFinite(targetSec)) {
      videoElement.currentTime = targetSec;
    }
    state.isSeeking = false;
    scheduleHideControls();
  });

  // Tap & double-tap gestures on player stage (excluding interactive buttons)
  playerStage.addEventListener("click", (e) => {
    if (e.target.closest("button, input")) return;

    if (state.isLocked) {
      unlockControlsBtn.classList.remove("hidden");
      return;
    }

    const now = Date.now();
    const rect = playerStage.getBoundingClientRect();
    const tapX = e.clientX - rect.left;
    const isDoubleTap = now - lastTapTime < 280 && Math.abs(tapX - lastTapX) < 80;

    if (isDoubleTap) {
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      lastTapTime = 0;
      if (tapX < rect.width * 0.4) {
        seekBy(-10);
        showToast("-10s", 900);
      } else if (tapX > rect.width * 0.6) {
        seekBy(10);
        showToast("+10s", 900);
      } else {
        togglePlayPause();
      }
      return;
    }

    lastTapTime = now;
    lastTapX = tapX;

    if (singleTapTimer) clearTimeout(singleTapTimer);
    singleTapTimer = setTimeout(() => {
      setControlsVisible(!state.controlsVisible);
      singleTapTimer = null;
    }, 240);
  });

  // HTML5 <video> playback lifecycle events
  videoElement.addEventListener("playing", () => {
    playerLoading.classList.add("hidden");
    updatePlayPauseIcons();
    startPlaybackCountdown();
    scheduleHideControls();
  });

  videoElement.addEventListener("pause", () => {
    stopPlaybackCountdown();
    persistCurrentVideoPosition();
    updatePlayPauseIcons();
    clearHideControlsTimer();
  });

  videoElement.addEventListener("ended", () => {
    stopPlaybackCountdown();
    persistCurrentVideoPosition();
    updatePlayPauseIcons();
    setControlsVisible(true);
  });

  videoElement.addEventListener("waiting", () => {
    playerLoading.classList.remove("hidden");
  });

  videoElement.addEventListener("canplay", () => {
    playerLoading.classList.add("hidden");
  });

  videoElement.addEventListener("timeupdate", updateTimelineUi);

  videoElement.addEventListener("error", () => {
    stopPlaybackCountdown();
    playerLoading.classList.add("hidden");
    if (!state.activeVideoId) return;
    errorDialogMessage.textContent =
      "Cannot play this video format in the current WebView. Try an MP4/H.264 video file.";
    errorDialogBackdrop.classList.remove("hidden");
  });

  document.addEventListener("fullscreenchange", () => {
    state.isFullscreen = Boolean(document.fullscreenElement);
    updateFullscreenIcons();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && !videoElement.paused) {
      videoElement.pause();
    } else if (!document.hidden && apiClient.isAuthenticated()) {
      apiClient.fetchPlaybackStatus().catch(() => {});
    }
  });
}

// ==================== BOOTSTRAP ====================
function initApp() {
  initTelegramWebApp({
    onBack: () => {
      if (state.unlockDialogOpen) {
        closeUnlockDialog();
      } else if (state.activeScreen === "player") {
        showHomeScreen();
      }
    },
  });

  rewardManager.init();
  rewardManager.subscribe(updateRewardUi);

  apiClient.initSession({
    rawInitData: getTelegramInitData(),
    onConfig: ({ monetagZoneId }) => {
      rewardManager.setProviderZoneId(monetagZoneId || "");
      if (!rewardRequestInFlight) {
        syncUnlockDialogState("idle");
      }
    },
    onUserRecord: (record) => {
      rewardManager.syncFromServerRecord(record);
    },
    onPlaybackStatus: (status) => {
      rewardManager.syncFromPlaybackStatus(status);
    },
    onRewardHistory: (events) => {
      rewardManager.syncRewardHistory(events);
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err || "Session check failed");
      console.warn("NovaPlayer TMA session notice:", msg);
      if (getTelegramInitData() && msg) {
        showToast(msg, 3500);
      }
    },
  });

  syncUnlockDialogState();
  wireEvents();
  renderVideoList();
}

initApp();
