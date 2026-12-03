import {
  calculateMix,
  DEFAULT_SETTINGS,
  validateSettings,
  validateTabId,
  validateVolume,
} from "./ducking.js";

// Audio port: start(tabId, streamId, gain), stop(tabId), setGain(tabId, gain, seconds).
export class MixerService {
  constructor(audio) {
    this.audio = audio;
    this.tabs = new Map();
    this.focusedTabId = null;
    this.settings = DEFAULT_SETTINGS;
  }

  async start(tabId, streamId) {
    validateTabId(tabId);
    if (this.tabs.has(tabId)) throw new Error("This tab is already managed.");
    const tab = { tabId, volume: 1, muted: false, audible: false };
    const mix = calculateMix([...this.tabs.values(), tab], this.focusedTabId, this.settings);
    await this.audio.start(tabId, streamId, mix.find((item) => item.tabId === tabId).gain);
    this.tabs.set(tabId, tab);
    this.apply();
  }

  stop(tabId) {
    validateTabId(tabId);
    this.tabs.delete(tabId);
    this.audio.stop(tabId);
    this.apply();
  }

  setTab(tabId, { volume, muted }) {
    const tab = this.tabs.get(validateTabId(tabId));
    if (!tab) throw new Error("Enable audio management on this tab first.");
    validateVolume(volume);
    if (typeof muted !== "boolean") throw new TypeError("Mute must be a boolean.");
    this.tabs.set(tabId, { ...tab, volume, muted });
    this.apply();
  }

  setActivity(tabId, audible) {
    const tab = this.tabs.get(tabId);
    if (tab && tab.audible !== audible) {
      this.tabs.set(tabId, { ...tab, audible });
      this.apply();
    }
  }

  sync(focusedTabId, settings) {
    if (focusedTabId !== null) validateTabId(focusedTabId);
    const validated = validateSettings(settings);
    this.focusedTabId = focusedTabId;
    this.settings = validated;
    this.apply();
  }

  snapshot() {
    return {
      focusedTabId: this.focusedTabId,
      settings: this.settings,
      tabs: calculateMix([...this.tabs.values()], this.focusedTabId, this.settings),
    };
  }

  apply() {
    for (const tab of this.snapshot().tabs) {
      this.audio.setGain(tab.tabId, tab.gain, {
        attack: this.settings.attackMs / 1000,
        release: this.settings.releaseMs / 1000,
      });
    }
  }
}
