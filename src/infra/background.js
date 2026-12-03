import { DEFAULT_SETTINGS, validateSettings, validateTabId } from "../domain/ducking.js";

const OFFSCREEN_PATH = "src/infra/offscreen.html";
const POPUP_PATH = "src/infra/popup.html";
let queue = Promise.resolve();
let lastError = null;
const popupFocus = new Map();

function serialize(operation) {
  const result = queue.then(operation);
  // Keep the queue usable; each caller still receives and handles the original rejection.
  queue = result.catch(() => {});
  return result;
}

async function reportError(error) {
  console.error("Focus Duck:", error);
  lastError = error.message;
  await chrome.action.setBadgeBackgroundColor({ color: "#c2413b" });
  await chrome.action.setBadgeText({ text: "!" });
  await chrome.action.setTitle({ title: `Focus Duck - ${error.message}` });
}

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["USER_MEDIA"],
    justification: "Mix user-authorized tab audio locally and detect sound for focus ducking.",
  });
}

async function audioCommand(action, payload = {}) {
  const response = await chrome.runtime.sendMessage({ target: "offscreen", action, ...payload });
  if (!response?.ok) throw new Error(response?.error || "The audio mixer did not respond.");
  return response.data;
}

async function getSettings() {
  const stored = await chrome.storage.local.get("settings");
  return stored.settings ? validateSettings(stored.settings) : DEFAULT_SETTINGS;
}

async function getPinnedTabId() {
  const stored = await chrome.storage.session.get("pinnedTabId");
  return Number.isInteger(stored.pinnedTabId) && stored.pinnedTabId >= 0
    ? stored.pinnedTabId : null;
}

async function setPinnedTabId(tabId) {
  if (tabId === null) await chrome.storage.session.remove("pinnedTabId");
  else await chrome.storage.session.set({ pinnedTabId: tabId });
}

async function activeTabContext() {
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
  const [tab] = await chrome.tabs.query({ active: true, windowId: window.id });
  const popupFocused = [...popupFocus.values()].some(
    (popup) => popup.windowId === window.id && popup.focused,
  );
  return {
    activeTabId: tab?.id ?? null,
    focusedTabId: window.focused || popupFocused ? tab?.id ?? null : null,
  };
}

async function syncAudio() {
  if (!(await hasOffscreen())) return;
  const pinnedTabId = await getPinnedTabId();
  const { focusedTabId } = await activeTabContext();
  const settings = await getSettings();
  // A pinned tab keeps ducking priority regardless of the real browser focus.
  const mix = await audioCommand("sync", { focusedTabId: pinnedTabId ?? focusedTabId, settings });
  if (pinnedTabId !== null && !mix.tabs.some((tab) => tab.tabId === pinnedTabId)) {
    await setPinnedTabId(null);
    await audioCommand("sync", { focusedTabId, settings });
  }
}

async function closeIfIdle(snapshot) {
  if (snapshot.tabs.length === 0) await chrome.offscreen.closeDocument();
}

async function releaseTab(tabId) {
  if (await hasOffscreen()) {
    await closeIfIdle(await audioCommand("stop", { tabId }));
  }
  if ((await getPinnedTabId()) === tabId) await setPinnedTabId(null);
}

async function snapshot() {
  await syncAudio();
  const mix = await hasOffscreen() ? await audioCommand("snapshot") : { tabs: [] };
  const tabs = await chrome.tabs.query({});
  const { activeTabId, focusedTabId } = await activeTabContext();
  return {
    settings: await getSettings(),
    activeTabId,
    focusedTabId,
    pinnedTabId: await getPinnedTabId(),
    error: lastError,
    tabs: tabs.map((tab) => ({
      tabId: tab.id,
      windowId: tab.windowId,
      title: tab.title || "Untitled tab",
      audible: Boolean(tab.audible),
      nativeMuted: Boolean(tab.mutedInfo?.muted),
      capturable: /^https?:\/\//.test(tab.url || ""),
      managed: mix.tabs.find((item) => item.tabId === tab.id) ?? null,
    })),
  };
}

async function handleCommand(message) {
  switch (message.action) {
    case "snapshot":
      return snapshot();
    case "start":
    case "start-if-unmanaged": {
      const tabId = validateTabId(message.tabId);
      if (tabId !== (await activeTabContext()).activeTabId) {
        throw new Error("Focus this tab and open the extension there to enable audio.");
      }
      const tab = await chrome.tabs.get(tabId);
      if (!/^https?:\/\//.test(tab.url || "")) {
        throw new Error("Chrome only allows this extension to manage ordinary HTTP(S) tabs.");
      }
      if (tab.mutedInfo?.muted) throw new Error("Unmute the tab before enabling audio.");
      if (message.action === "start-if-unmanaged" && await hasOffscreen()) {
        const mix = await audioCommand("snapshot");
        if (mix.tabs.some((item) => item.tabId === tabId)) break;
      }
      await ensureOffscreen();
      await syncAudio();
      try {
        const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
        await audioCommand("start", { tabId, streamId });
      } catch (error) {
        await closeIfIdle(await audioCommand("snapshot"));
        throw error;
      }
      break;
    }
    case "stop":
      await releaseTab(validateTabId(message.tabId));
      break;
    case "set-tab":
      if (!(await hasOffscreen())) throw new Error("Enable audio management first.");
      await audioCommand("set-tab", {
        tabId: validateTabId(message.tabId), volume: message.volume, muted: message.muted,
      });
      break;
    case "pin": {
      const tabId = validateTabId(message.tabId);
      if (typeof message.pinned !== "boolean") throw new TypeError("Pinned must be a boolean.");
      if (message.pinned) {
        if (!(await hasOffscreen())) throw new Error("Enable audio management first.");
        const mix = await audioCommand("snapshot");
        if (!mix.tabs.some((tab) => tab.tabId === tabId)) {
          throw new Error("Enable audio management on this tab before pinning it.");
        }
        await setPinnedTabId(tabId);
      } else if ((await getPinnedTabId()) === tabId) {
        await setPinnedTabId(null);
      }
      await syncAudio();
      break;
    }
    case "settings": {
      const settings = validateSettings(message.settings);
      await chrome.storage.local.set({ settings });
      await syncAudio();
      break;
    }
    case "native-mute": {
      const tabId = validateTabId(message.tabId);
      if (typeof message.muted !== "boolean") throw new TypeError("Mute must be a boolean.");
      if (await hasOffscreen()) {
        const mix = await audioCommand("snapshot");
        if (mix.tabs.some((tab) => tab.tabId === tabId)) {
          throw new Error("Use the mixer mute control for managed tabs.");
        }
      }
      await chrome.tabs.update(tabId, { muted: message.muted });
      break;
    }
    case "focus": {
      const tab = await chrome.tabs.get(validateTabId(message.tabId));
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      break;
    }
    default:
      throw new Error("Unknown extension command.");
  }
  lastError = null;
  await chrome.action.setBadgeText({ text: "" });
  await chrome.action.setTitle({ title: "Focus Duck - manage this tab's audio" });
  return snapshot();
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "background" || sender.id !== chrome.runtime.id || sender.tab) {
    return false;
  }
  if (sender.url === chrome.runtime.getURL(OFFSCREEN_PATH) && message.action === "audio-error") {
    reportError(new Error(message.error)).catch(console.error);
    respond({ ok: true });
    return false;
  }
  if (sender.url !== chrome.runtime.getURL(POPUP_PATH)) return false;
  serialize(() => handleCommand(message)).then(
    (data) => respond({ ok: true, data }),
    async (error) => {
      try {
        await reportError(error);
      } catch (badgeError) {
        console.error("Cannot display extension error:", badgeError);
      }
      respond({ ok: false, error: error.message });
    },
  );
  return true;
});

function onFocusChanged() {
  serialize(syncAudio).catch((error) => reportError(error).catch(console.error));
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "popup-focus") return;
  if (port.sender?.id !== chrome.runtime.id
    || port.sender.url !== chrome.runtime.getURL(POPUP_PATH) || port.sender.tab) {
    port.disconnect();
    return;
  }
  port.onMessage.addListener((message) => {
    if (!Number.isInteger(message?.windowId) || message.windowId < 0
      || typeof message.focused !== "boolean") {
      reportError(new TypeError("Invalid popup focus state.")).catch(console.error);
      return;
    }
    popupFocus.set(port, { windowId: message.windowId, focused: message.focused });
    onFocusChanged();
  });
  port.onDisconnect.addListener(() => {
    popupFocus.delete(port);
    onFocusChanged();
  });
});

chrome.tabs.onActivated.addListener(onFocusChanged);
chrome.windows.onFocusChanged.addListener(onFocusChanged);
chrome.tabs.onRemoved.addListener((tabId) => {
  serialize(async () => {
    await releaseTab(tabId);
    await syncAudio();
  }).catch((error) => reportError(error).catch(console.error));
});

chrome.tabCapture.onStatusChanged.addListener(({ tabId, status }) => {
  if (status !== "stopped" && status !== "error") return;
  serialize(async () => {
    await releaseTab(tabId);
    await syncAudio();
    if (status === "error") throw new Error(`Chrome stopped audio capture for tab ${tabId}. Enable it again.`);
  }).catch((error) => reportError(error).catch(console.error));
});
