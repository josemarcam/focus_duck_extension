export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  duckLevel: 0.2,
  attackMs: 120,
  releaseMs: 350,
});

export function validateSettings(value) {
  if (!value || typeof value.enabled !== "boolean") {
    throw new TypeError("Ducking enabled must be a boolean.");
  }
  for (const [key, min, max] of [
    ["duckLevel", 0, 1],
    ["attackMs", 20, 2000],
    ["releaseMs", 20, 3000],
  ]) {
    if (!Number.isFinite(value[key]) || value[key] < min || value[key] > max) {
      throw new RangeError(`${key} must be between ${min} and ${max}.`);
    }
  }
  return Object.freeze({
    enabled: value.enabled,
    duckLevel: value.duckLevel,
    attackMs: value.attackMs,
    releaseMs: value.releaseMs,
  });
}

export function validateTabId(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new TypeError("A valid tab ID is required.");
  }
  return tabId;
}

export function validateVolume(volume) {
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new RangeError("Volume must be between 0 and 1.");
  }
  return volume;
}

export function calculateMix(tabs, focusedTabId, settings) {
  const focused = tabs.find((tab) => tab.tabId === focusedTabId);
  const ducking = Boolean(
    settings.enabled && focused?.audible && !focused.muted && focused.volume > 0,
  );
  return tabs.map((tab) => {
    const ducked = ducking && tab.tabId !== focusedTabId && !tab.muted && tab.volume > 0;
    return {
      ...tab,
      ducked,
      gain: tab.muted ? 0 : tab.volume * (ducked ? settings.duckLevel : 1),
    };
  });
}
