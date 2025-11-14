const STATE_KEY = "speedState";
const DEFAULT_STATE = {
  isRunning: false,
  lastMbps: null,
  lastRunAt: null,
  lastBytes: null,
  lastDuration: null,
  lastError: null,
  trigger: "startup"
};

const speedValue = document.getElementById("speedValue");
const speedUnit = document.getElementById("speedUnit");
const meta = document.getElementById("meta");
const errorBox = document.getElementById("error");
const runButton = document.getElementById("runTest");

function formatSpeed(mbps) {
  if (mbps == null) {
    return { value: "--", unit: "Mbps" };
  }

  if (mbps >= 1024) {
    const gbps = mbps / 1024;
    const formatted = gbps >= 100 ? gbps.toFixed(0) : gbps.toFixed(2);
    return { value: formatted, unit: "Gbps" };
  }

  if (mbps >= 1) {
    const formatted = mbps >= 100 ? mbps.toFixed(0) : mbps.toFixed(2);
    return { value: formatted, unit: "Mbps" };
  }

  const kbps = mbps * 1024;
  const formatted = kbps >= 100 ? kbps.toFixed(0) : kbps.toFixed(1);
  return { value: formatted, unit: "Kbps" };
}

function formatMeta(state) {
  const hasManualResult = state?.trigger === "manual" && state.lastMbps != null;
  if (!hasManualResult) {
    return state.isRunning ? "Measuring..." : "Press ▶ to start a test.";
  }

  const updated = new Date(state.lastRunAt || Date.now());
  const duration = state.lastDuration?.toFixed
    ? `${state.lastDuration.toFixed(2)}s`
    : "n/a";
  const size = state.lastBytes
    ? `${(state.lastBytes / (1024 * 1024)).toFixed(2)} MB`
    : "n/a";
  const status = state.isRunning ? "Testing..." : "Updated";
  return ``;
}

function render(state = DEFAULT_STATE) {
  const hasManualResult = state?.trigger === "manual" && state.lastMbps != null;

  if (hasManualResult) {
    const { value, unit } = formatSpeed(state.lastMbps);
    speedValue.textContent = state.isRunning ? `${value}↓` : value;
    speedUnit.textContent = unit;
  } else {
    speedValue.textContent = state.isRunning ? "0↓" : "0";
    speedUnit.textContent = "Mbps";
  }

  meta.textContent = formatMeta(state);

  errorBox.textContent = state.lastError ? `Last error: ${state.lastError}` : "";
  runButton.disabled = state.isRunning;
  runButton.textContent = state.isRunning ? "⏸" : "▶";
}

function fetchState() {
  chrome.runtime.sendMessage({ type: "GET_STATE" }, (response) => {
    if (chrome.runtime.lastError) {
      errorBox.textContent = chrome.runtime.lastError.message;
      return;
    }
    render(response?.state || DEFAULT_STATE);
  });
}

runButton.addEventListener("click", () => {
  runButton.disabled = true;
  chrome.runtime.sendMessage({ type: "RUN_SPEED_TEST" }, (response) => {
    if (chrome.runtime.lastError) {
      errorBox.textContent = chrome.runtime.lastError.message;
      runButton.disabled = false;
      return;
    }
    if (response?.reason === "in-progress") return;
  });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[STATE_KEY]) return;
  render(changes[STATE_KEY].newValue);
});

fetchState();
