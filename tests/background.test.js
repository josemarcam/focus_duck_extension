import test from "node:test";
import assert from "node:assert/strict";
import { MixerService } from "../src/domain/mixer-service.js";
import { DEFAULT_SETTINGS } from "../src/domain/ducking.js";

function event() {
  return { listeners: [], addListener(listener) { this.listeners.push(listener); } };
}

async function fixture() {
  const mixer = new MixerService({ start: async () => {}, stop: () => {}, setGain: () => {} });
  const state = {
    offscreen: false, focused: true, focusedId: 1, settings: undefined,
    creates: 0, closes: 0, captures: [], badge: "", captureError: null, session: {},
  };
  const tabs = [
    { id: 1, windowId: 10, title: "First", url: "https://example.test", mutedInfo: { muted: false } },
    { id: 2, windowId: 10, title: "Second", url: "https://example.test/two", mutedInfo: { muted: false } },
    { id: 3, windowId: 10, title: "Extensions", url: "chrome://extensions", mutedInfo: { muted: false } },
  ];
  const chrome = {
    runtime: {
      id: "test-extension", getURL: (path) => `chrome-extension://test-extension/${path}`,
      getContexts: async () => state.offscreen ? [{}] : [],
      onMessage: event(), onConnect: event(),
      sendMessage: async (message) => {
        switch (message.action) {
          case "sync": mixer.sync(message.focusedTabId, message.settings); break;
          case "start": await mixer.start(message.tabId, message.streamId); break;
          case "stop": mixer.stop(message.tabId); break;
          case "set-tab": mixer.setTab(message.tabId, message); break;
          case "snapshot": break;
          default: throw new Error("Unexpected audio message");
        }
        return { ok: true, data: mixer.snapshot() };
      },
    },
    tabs: {
      query: async (query) => query.active ? tabs.filter((tab) => tab.id === state.focusedId) : tabs,
      get: async (id) => tabs.find((tab) => tab.id === id),
      update: async (id, update) => {
        if (update.active) state.focusedId = id;
        if ("muted" in update) tabs.find((tab) => tab.id === id).mutedInfo.muted = update.muted;
      },
      onActivated: event(), onRemoved: event(),
    },
    windows: {
      getLastFocused: async () => ({ id: 10, focused: state.focused }),
      update: async () => { state.focused = true; },
      onFocusChanged: event(),
    },
    offscreen: {
      createDocument: async (options) => {
        assert.deepEqual(options.reasons, ["USER_MEDIA"]);
        state.offscreen = true; state.creates++;
      },
      closeDocument: async () => { state.offscreen = false; state.closes++; },
    },
    tabCapture: {
      onStatusChanged: event(),
      getMediaStreamId: async ({ targetTabId }) => {
        if (state.captureError) throw state.captureError;
        state.captures.push(targetTabId);
        return `stream-${targetTabId}`;
      },
    },
    storage: {
      local: {
        get: async () => ({ settings: state.settings }),
        set: async ({ settings }) => { state.settings = settings; },
      },
      session: {
        get: async (key) => (key in state.session ? { [key]: state.session[key] } : {}),
        set: async (items) => { Object.assign(state.session, items); },
        remove: async (key) => { delete state.session[key]; },
      },
    },
    action: {
      setBadgeText: async ({ text }) => { state.badge = text; },
      setBadgeBackgroundColor: async () => {}, setTitle: async () => {},
    },
  };
  globalThis.chrome = chrome;
  await import(`../src/infra/background.js?fixture=${Math.random()}`);
  const listener = chrome.runtime.onMessage.listeners[0];
  const send = (action, payload = {}, sender = {
    id: chrome.runtime.id, url: chrome.runtime.getURL("src/infra/popup.html"),
  }) => new Promise((resolve) => {
    const asyncResponse = listener({ target: "background", action, ...payload }, sender, resolve);
    if (!asyncResponse) resolve(undefined);
  });
  return { chrome, state, mixer, send };
}

function connectPopup(f, windowId = 10) {
  const port = {
    name: "popup-focus",
    sender: { id: f.chrome.runtime.id, url: f.chrome.runtime.getURL("src/infra/popup.html") },
    onMessage: event(), onDisconnect: event(),
    disconnect() { for (const listener of this.onDisconnect.listeners) listener(); },
  };
  for (const listener of f.chrome.runtime.onConnect.listeners) listener(port);
  return {
    focus(focused) {
      for (const listener of port.onMessage.listeners) listener({ windowId, focused });
    },
    disconnect: () => port.disconnect(),
  };
}

async function soundingTabs(f) {
  await f.send("start", { tabId: 1 });
  f.state.focusedId = 2;
  await f.send("start", { tabId: 2 });
  f.state.focusedId = 1;
  await f.send("snapshot");
  f.mixer.setActivity(1, true);
}

test("pinned tab keeps ducking priority while unfocused; unpin restores focus behavior", async () => {
  const f = await fixture();
  await soundingTabs(f);
  f.mixer.setActivity(2, true);
  assert.equal((await f.send("pin", { tabId: 2, pinned: true })).ok, true);
  assert.equal(f.mixer.snapshot().focusedTabId, 2);
  assert.deepEqual(f.mixer.snapshot().tabs.map((tab) => tab.gain), [0.2, 1]);

  f.state.focused = false;
  const snapshot = (await f.send("snapshot")).data;
  assert.equal(snapshot.pinnedTabId, 2);
  assert.equal(f.mixer.snapshot().focusedTabId, 2);
  assert.equal(f.mixer.snapshot().tabs[0].gain, 0.2);

  f.state.focused = true;
  assert.equal((await f.send("pin", { tabId: 2, pinned: false })).ok, true);
  assert.equal(f.mixer.snapshot().focusedTabId, 1);
  assert.equal(f.mixer.snapshot().tabs[1].gain, 0.2);
  assert.equal((await f.send("snapshot")).data.pinnedTabId, null);
});

test("pinning requires a managed tab and the pin clears when its capture ends", async () => {
  const f = await fixture();
  assert.equal((await f.send("pin", { tabId: 1, pinned: true })).ok, false);
  await f.send("start", { tabId: 1 });
  assert.equal((await f.send("pin", { tabId: 2, pinned: true })).ok, false);
  f.state.focusedId = 2;
  await f.send("start", { tabId: 2 });
  assert.equal((await f.send("pin", { tabId: 2, pinned: true })).ok, true);
  f.state.focusedId = 1;
  f.mixer.setActivity(2, true);
  await f.send("snapshot");
  assert.equal(f.mixer.snapshot().tabs[0].gain, 0.2);

  f.chrome.tabs.onRemoved.listeners[0](2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await f.send("snapshot")).data.pinnedTabId, null);
  assert.equal(f.mixer.snapshot().focusedTabId, 1);
  assert.equal(f.mixer.snapshot().tabs[0].gain, 1);
});

test("a stale pin left by an offscreen-side stop is cleared on the next sync", async () => {
  const f = await fixture();
  await soundingTabs(f);
  assert.equal((await f.send("pin", { tabId: 2, pinned: true })).ok, true);
  f.mixer.stop(2);
  assert.equal((await f.send("snapshot")).data.pinnedTabId, null);
  assert.equal(f.mixer.snapshot().focusedTabId, 1);
});

test("popup focus keeps the underlying tab ducking and recovers from blur without a tab switch", async () => {
  const f = await fixture();
  await soundingTabs(f);
  const popup = connectPopup(f);
  f.state.focused = false;
  popup.focus(true);
  const snapshot = (await f.send("snapshot")).data;
  assert.equal(snapshot.focusedTabId, 1);
  assert.equal(snapshot.tabs[1].managed.gain, 0.2);

  popup.focus(false);
  await f.send("snapshot");
  assert.equal(f.mixer.snapshot().tabs[1].gain, 1);
  popup.focus(true);
  await f.send("snapshot");
  assert.equal(f.mixer.snapshot().tabs[1].gain, 0.2);

  f.state.focused = true;
  popup.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.mixer.snapshot().focusedTabId, 1);
  assert.equal(f.mixer.snapshot().tabs[1].gain, 0.2);
});

test("popup disconnect resyncs ducking without requests and another window's popup cannot claim focus", async () => {
  const f = await fixture();
  await soundingTabs(f);
  f.state.focused = false;
  const otherPopup = connectPopup(f, 20);
  otherPopup.focus(true);
  await f.send("snapshot");
  assert.equal(f.mixer.snapshot().focusedTabId, null);
  const popup = connectPopup(f);
  popup.focus(true);
  await f.send("snapshot");
  assert.equal(f.mixer.snapshot().tabs[1].gain, 0.2);
  popup.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.mixer.snapshot().focusedTabId, null);
  assert.equal(f.mixer.snapshot().tabs[1].gain, 1);
});

test("worker authorizes only focused eligible tabs and creates one shared mixer", async () => {
  const f = await fixture();
  assert.equal((await f.send("start", { tabId: 2 })).ok, false);
  assert.equal(f.state.creates, 0);
  assert.equal((await f.send("start", { tabId: 1 })).ok, true);
  f.state.focusedId = 2;
  assert.equal((await f.send("start", { tabId: 2 })).ok, true);
  assert.equal(f.state.creates, 1);
  assert.deepEqual(f.state.captures, [1, 2]);
  const snapshot = (await f.send("snapshot")).data;
  assert.equal(snapshot.tabs.length, 3);
  assert.equal(snapshot.tabs[2].capturable, false);
  f.state.focusedId = 3;
  assert.equal((await f.send("start", { tabId: 3 })).ok, false);
});

test("popup capture eligibility uses the active tab even when the window reports unfocused", async () => {
  const f = await fixture();
  f.state.focused = false;
  const snapshot = (await f.send("snapshot")).data;
  assert.equal(snapshot.activeTabId, 1);
  assert.equal(snapshot.focusedTabId, null);
  assert.equal((await f.send("start", { tabId: 1 })).ok, true);
  assert.deepEqual(f.state.captures, [1]);
  assert.equal(f.mixer.snapshot().focusedTabId, null);
  assert.equal((await f.send("start", { tabId: 2 })).ok, false);
});

test("automatic start is idempotent and only captures the active eligible tab", async () => {
  const f = await fixture();
  assert.equal((await f.send("start-if-unmanaged", { tabId: 2 })).ok, false);
  assert.equal((await f.send("start-if-unmanaged", { tabId: 1 })).ok, true);
  assert.equal((await f.send("start-if-unmanaged", { tabId: 1 })).ok, true);
  assert.deepEqual(f.state.captures, [1]);
  assert.equal(f.mixer.snapshot().tabs.length, 1);
  f.state.focusedId = 3;
  assert.equal((await f.send("start-if-unmanaged", { tabId: 3 })).ok, false);
  assert.deepEqual(f.state.captures, [1]);
});

test("worker restart reconnects to offscreen state; outside-window focus restores gains", async () => {
  const f = await fixture();
  await f.send("start", { tabId: 1 });
  f.state.focusedId = 2;
  await f.send("start", { tabId: 2 });
  f.state.focusedId = 1;
  await f.send("snapshot");
  f.mixer.setActivity(1, true);
  assert.equal(f.mixer.snapshot().tabs[1].gain, 0.2);
  f.chrome.runtime.onMessage.listeners = [];
  await import(`../src/infra/background.js?restart=${Math.random()}`);
  const listener = f.chrome.runtime.onMessage.listeners[0];
  const snapshot = await new Promise((resolve) => listener(
    { target: "background", action: "snapshot" },
    { id: f.chrome.runtime.id, url: f.chrome.runtime.getURL("src/infra/popup.html") }, resolve,
  ));
  assert.equal(snapshot.data.tabs.filter((tab) => tab.managed).length, 2);
  assert.equal(f.state.creates, 1);
  f.state.focused = false;
  await f.send("snapshot");
  assert.equal(f.mixer.snapshot().tabs[1].gain, 1);
});

test("settings persist, native mute is separate, and final stop closes the document", async () => {
  const f = await fixture();
  const settings = { ...DEFAULT_SETTINGS, duckLevel: 0.4 };
  await f.send("settings", { settings });
  assert.deepEqual(f.state.settings, settings);
  await f.send("native-mute", { tabId: 2, muted: true });
  assert.equal((await f.send("snapshot")).data.tabs[1].nativeMuted, true);
  f.state.focusedId = 2;
  assert.equal((await f.send("start", { tabId: 2 })).ok, false);
  f.state.focusedId = 1;
  await f.send("start", { tabId: 1 });
  assert.equal((await f.send("native-mute", { tabId: 1, muted: true })).ok, false);
  await f.send("stop", { tabId: 1 });
  assert.equal(f.state.closes, 1);
  assert.equal(f.state.offscreen, false);
});

test("capture failures surface explicitly, release idle document, and do not poison queue", async () => {
  const f = await fixture();
  f.state.captureError = new Error("Capture denied");
  const result = await f.send("start", { tabId: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "Capture denied");
  assert.equal(f.state.badge, "!");
  assert.equal(f.state.offscreen, false);
  f.state.captureError = null;
  assert.equal((await f.send("start", { tabId: 1 })).ok, true);
  assert.equal(f.state.badge, "");
});

test("messages from content scripts or untrusted extension pages cannot capture", async () => {
  const f = await fixture();
  assert.equal(await f.send("start", { tabId: 1 }, {
    id: f.chrome.runtime.id, url: "https://example.test", tab: { id: 1 },
  }), undefined);
  assert.equal(await f.send("start", { tabId: 1 }, {
    id: "another-extension", url: f.chrome.runtime.getURL("src/infra/popup.html"),
  }), undefined);
  assert.equal(f.state.creates, 0);
});

test("browser-stopped capture releases the final offscreen document", async () => {
  const f = await fixture();
  await f.send("start", { tabId: 1 });
  f.chrome.tabCapture.onStatusChanged.listeners[0]({ tabId: 1, status: "stopped" });
  const result = await f.send("snapshot");
  assert.equal(result.data.tabs[0].managed, null);
  assert.equal(f.state.closes, 1);
  assert.equal(f.state.offscreen, false);
});
