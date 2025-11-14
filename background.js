const DOWNLOAD_URL = "https://speed.cloudflare.com/__down?bytes=2000000";
const STATE_KEY = "speedState";
const MAX_TEST_DURATION_MS = 20000;
const PROGRESS_INTERVAL_MS = 1000;
const REFRESH_INTERVAL_MINUTES = 5 / 60;
const MIN_MANUAL_DURATION_MS = 3000;

const defaultState = {
  isRunning: false,
  lastMbps: null,
  lastRunAt: null,
  lastBytes: null,
  lastDuration: null,
  lastError: null,
  trigger: "startup"
};

let cachedState = { ...defaultState };
let inFlightTest = null;
let inFlightMeta = null;

chrome.storage.local.get([STATE_KEY], (result) => {
  const stored = result[STATE_KEY];
  if (stored) {
    cachedState = { ...defaultState, ...stored, isRunning: false };
  } else {
    chrome.storage.local.set({ [STATE_KEY]: cachedState });
  }
  hydrateBadgeFromState();
});

function storageSet(value) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(value, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

function setBadgeLoading() {
  // keep previous text so the badge does not flash "..."
  chrome.action.setBadgeBackgroundColor({ color: "#1976d2" });
}

function setBadgeError() {
  chrome.action.setBadgeText({ text: "0⌄" });
  chrome.action.setBadgeBackgroundColor({ color: "#d32f2f" });
}

const UNIT_SUPERSCRIPTS = {
  K: "ᵏ̬",
  M: "ᵐ̬",
  G: "ᴳ̬"
};

function withSuperscript(value, unit) {
  return `${value}${UNIT_SUPERSCRIPTS[unit] || ""}`;
}

function formatBadgeText(mbps) {
  if (mbps == null || Number.isNaN(mbps)) {
    return "-";
  }

  if (mbps >= 1024) {
    const gbps = mbps / 1024;
    return withSuperscript(`${Math.round(gbps)}`, "G");
  }

  if (mbps >= 1) {
    return withSuperscript(`${Math.round(mbps)}`, "M");
  }

  const kbps = mbps * 1024;
  return withSuperscript(`${Math.round(kbps)}`, "K");
}

function setBadgeMbps(mbps) {
  chrome.action.setBadgeText({ text: formatBadgeText(mbps) });
  chrome.action.setBadgeBackgroundColor({ color: "#1976d2" });
}

function hydrateBadgeFromState() {
  if (cachedState.isRunning) {
    setBadgeLoading();
    return;
  }
  if (cachedState.lastMbps != null) {
    setBadgeMbps(cachedState.lastMbps);
    return;
  }
  if (cachedState.lastError) {
    setBadgeError();
    return;
  }
  chrome.action.setBadgeText({ text: "-" });
  chrome.action.setBadgeBackgroundColor({ color: "#9e9e9e" });
}

async function updateState(patch) {
  cachedState = { ...cachedState, ...patch };
  await storageSet({ [STATE_KEY]: cachedState });
  return cachedState;
}

async function downloadSample(signal, onProgress, minDurationMs = 0) {
  const start = performance.now();
  let bytesReceived = 0;
  let lastProgressTs = start;

  async function pumpOnce() {
    const response = await fetch(DOWNLOAD_URL, {
      cache: "no-store",
      mode: "cors",
      signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    if (!response.body) {
      throw new Error("ReadableStream unavailable");
    }

    const reader = response.body.getReader();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesReceived += value.length;

      const now = performance.now();
      if (onProgress && now - lastProgressTs >= PROGRESS_INTERVAL_MS) {
        const seconds = (now - start) / 1000;
        await onProgress({ bytesReceived, seconds });
        lastProgressTs = now;
      }

      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
    }
  }

  await pumpOnce();

  while (!signal.aborted && performance.now() - start < minDurationMs) {
    await pumpOnce();
  }

  const seconds = (performance.now() - start) / 1000;
  if (onProgress) {
    await onProgress({ bytesReceived, seconds });
  }
  return { bytesReceived, seconds };
}

async function runSpeedTest(
  trigger = "manual",
  { persist = true, minDurationMs = 0, priority = false } = {}
) {
  if (inFlightTest) {
    if (priority) {
      if (inFlightMeta?.persist) {
        return { started: false, reason: "in-progress" };
      }
      try {
        await inFlightTest;
      } catch (_) {
        // ignore
      }
    } else {
      return { started: false, reason: "in-progress" };
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("timeout"), MAX_TEST_DURATION_MS);

  setBadgeLoading();
  if (persist) {
    await updateState({ isRunning: true, lastError: null, trigger });
  }

  const testPromise = (async () => {
    let latestProgress = null;

    try {
      const { bytesReceived, seconds } = await downloadSample(
        controller.signal,
        async ({ bytesReceived: progressBytes, seconds: progressSeconds }) => {
          if (!progressSeconds) return;
          const progressBits = progressBytes * 8;
          const progressMbps = progressBits / progressSeconds / (1024 * 1024);
          latestProgress = {
            bytesReceived: progressBytes,
            seconds: progressSeconds,
            mbps: progressMbps
          };
        },
        minDurationMs
      );
      const bits = bytesReceived * 8;
      const mbps = bits / seconds / (1024 * 1024);

      if (persist) {
        await updateState({
          isRunning: false,
          lastMbps: mbps,
          lastRunAt: Date.now(),
          lastBytes: bytesReceived,
          lastDuration: seconds,
          lastError: null,
          trigger
        });
      }
      setBadgeMbps(mbps);
      return { started: true, mbps };
    } catch (error) {
      console.error("Speed test failed", error);
      const timedOut =
        error === "timeout" ||
        error?.message === "timeout" ||
        error?.name === "AbortError";
      const errorMessage =
        (typeof error === "object" && error?.message) ||
        error?.name ||
        String(error);

      if (timedOut && latestProgress?.seconds) {
        const { bytesReceived, seconds, mbps } = latestProgress;
        if (persist) {
          await updateState({
            isRunning: false,
            lastMbps: mbps,
            lastRunAt: Date.now(),
            lastBytes: bytesReceived,
            lastDuration: seconds,
            lastError: null,
            trigger
          });
        }
        setBadgeMbps(mbps);
        return { started: true, mbps, partial: true };
      }

      if (persist) {
        await updateState({
          isRunning: false,
          lastError: errorMessage,
          lastRunAt: Date.now(),
          trigger
        });
      }
      setBadgeError();
      return { started: true, error: errorMessage };
    } finally {
      clearTimeout(timeout);
      inFlightTest = null;
      inFlightMeta = null;
    }
  })();

  inFlightTest = testPromise;
  inFlightMeta = { persist, trigger };
  return testPromise;
}

function scheduleRepeatingAlarm() {
  chrome.alarms.create("speed_test", {
    periodInMinutes: REFRESH_INTERVAL_MINUTES,
    delayInMinutes: REFRESH_INTERVAL_MINUTES
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  hydrateBadgeFromState();
  scheduleRepeatingAlarm();
  await runSpeedTest("install", {
    persist: false,
    minDurationMs: MIN_MANUAL_DURATION_MS
  });
});

chrome.runtime.onStartup.addListener(async () => {
  hydrateBadgeFromState();
  scheduleRepeatingAlarm();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "speed_test") {
    await runSpeedTest("alarm", {
      persist: false,
      minDurationMs: MIN_MANUAL_DURATION_MS
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "RUN_SPEED_TEST") {
    runSpeedTest("manual", {
      persist: true,
      minDurationMs: MIN_MANUAL_DURATION_MS,
      priority: true
    })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ started: false, error: error.message }));
    return true;
  }
  if (message?.type === "GET_STATE") {
    sendResponse({ state: cachedState });
  }
});
