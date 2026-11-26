/**
 * Telegram Mini App WebApp SDK wrapper with safe browser fallback.
 */

let backCallback = null;

function getWebApp() {
  return window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
}

export function isRunningInTelegram() {
  const tg = getWebApp();
  return Boolean(tg && tg.initData && tg.initData.length > 0);
}

/**
 * Returns raw Telegram-signed initData string for server-side HMAC-SHA256 verification.
 * Never parse or trust initDataUnsafe on the client as authoritative user identity.
 */
export function getTelegramInitData() {
  const tg = getWebApp();
  return tg && typeof tg.initData === "string" ? tg.initData : "";
}

function syncAppHeight() {
  const tg = getWebApp();
  const height =
    tg && typeof tg.viewportStableHeight === "number" && tg.viewportStableHeight > 0
      ? `${tg.viewportStableHeight}px`
      : `${window.innerHeight}px`;
  document.documentElement.style.setProperty("--app-height", height);
}

export function initTelegramWebApp({ onBack } = {}) {
  backCallback = typeof onBack === "function" ? onBack : null;
  const tg = getWebApp();

  syncAppHeight();
  window.addEventListener("resize", syncAppHeight);

  if (!tg) {
    return null;
  }

  try {
    tg.ready();
    tg.expand();
  } catch {
    // Ignore SDK errors outside Telegram WebView
  }

  // Enforce NovaPlayer dark theme inside Telegram container
  try {
    if (typeof tg.setHeaderColor === "function") {
      tg.setHeaderColor("#1E1E1E");
    }
    if (typeof tg.setBackgroundColor === "function") {
      tg.setBackgroundColor("#121212");
    }
    if (typeof tg.setBottomBarColor === "function") {
      tg.setBottomBarColor("#121212");
    }
  } catch {
    // Some older Telegram clients may not support color methods
  }

  if (typeof tg.onEvent === "function") {
    tg.onEvent("viewportChanged", () => {
      syncAppHeight();
    });
  }

  if (tg.BackButton && typeof tg.BackButton.onClick === "function") {
    tg.BackButton.onClick(() => {
      if (backCallback) {
        backCallback();
      }
    });
  }

  return tg;
}

export function setBackButtonVisible(visible) {
  const tg = getWebApp();
  if (!tg || !tg.BackButton) return;

  try {
    if (visible) {
      tg.BackButton.show();
    } else {
      tg.BackButton.hide();
    }
  } catch {
    // Ignore if unsupported
  }
}

export function requestMiniAppFullscreen(enter) {
  const tg = getWebApp();
  if (!tg) return;

  try {
    if (enter && typeof tg.requestFullscreen === "function") {
      tg.requestFullscreen();
    } else if (!enter && typeof tg.exitFullscreen === "function") {
      tg.exitFullscreen();
    }
  } catch {
    // Safe fallback handled by DOM fullscreen API
  }
}
