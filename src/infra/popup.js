const $ = (selector) => document.querySelector(selector);
let state;
let busy = false;
let collapsedTabsScrollTop = 0;
let tabsExpanded = true;
let storageError = null;
let renderedState = null;

function showError(message) {
  $("#error").textContent = message || "";
  $("#error").hidden = !message;
}

async function request(action, payload = {}) {
  const response = await chrome.runtime.sendMessage({ target: "background", action, ...payload });
  if (!response?.ok) throw new Error(response?.error || "The extension did not respond.");
  return response.data;
}

async function command(action, payload) {
  if (busy) return false;
  busy = true;
  document.body.setAttribute("aria-busy", "true");
  try {
    state = await request(action, payload);
    render();
    return true;
  } catch (error) {
    showError(error.message);
    return false;
  } finally {
    busy = false;
    document.body.removeAttribute("aria-busy");
  }
}

function render() {
  showError(state.error || storageError);
  const nextRenderedState = JSON.stringify(state);
  if (nextRenderedState === renderedState) return;

  const active = document.activeElement;
  const activeTabId = active?.closest(".tab")?.dataset.tabId;
  const activeControl = activeTabId ? active.className : null;
  const scrollTop = $("#tabs").scrollTop;
  const playerTabId = state.pinnedTabId ?? state.focusedTabId;
  $("#enabled").checked = state.settings.enabled;
  $("#duck-level").value = Math.round(state.settings.duckLevel * 100);
  $("#duck-value").textContent = `${Math.round(state.settings.duckLevel * 100)}%`;
  $("#attack").value = state.settings.attackMs;
  $("#release").value = state.settings.releaseMs;
  $("#count").textContent = `${state.tabs.filter((tab) => tab.managed).length} managed`;
  const otherTabCount = state.tabs.filter((tab) => tab.tabId !== playerTabId).length;
  $("#empty").hidden = otherTabCount > 0;
  $("#empty").textContent = state.tabs.length ? "No other tabs." : "No tabs available.";
  $("#player-empty").hidden = state.tabs.some((tab) => tab.tabId === playerTabId);

  const fragment = document.createDocumentFragment();
  const playerFragment = document.createDocumentFragment();
  const sorted = [...state.tabs].sort((a, b) =>
    Number(b.tabId === state.activeTabId) - Number(a.tabId === state.activeTabId)
    || Number(b.tabId === state.pinnedTabId) - Number(a.tabId === state.pinnedTabId)
    || Number(Boolean(b.managed)) - Number(Boolean(a.managed)) || a.tabId - b.tabId,
  );
  for (const tab of sorted) {
    const row = $("#tab-template").content.firstElementChild.cloneNode(true);
    row.dataset.tabId = tab.tabId;
    const managed = tab.managed;
    const activeTab = tab.tabId === state.activeTabId;
    const focused = tab.tabId === state.focusedTabId;
    const pinned = tab.tabId === state.pinnedTabId;
    const muted = managed ? managed.muted : tab.nativeMuted;
    row.classList.toggle("focused", focused);
    row.classList.toggle("pinned", pinned);
    row.classList.toggle("sounding", managed ? managed.audible && !muted : tab.audible);
    row.querySelector("h3").textContent = tab.title;
    row.querySelector("h3").title = tab.title;
    const status = [];
    if (pinned) status.push("Pinned");
    if (focused) status.push("Focused");
    else if (activeTab) status.push("Active");
    if (muted) status.push("Muted");
    if (managed) {
      status.push(managed.ducked ? `Ducked to ${Math.round(managed.gain * 100)}%`
        : managed.audible ? "Sound detected" : "Waiting for sound");
    } else {
      status.push(tab.capturable ? "Not managed" : "Chrome restricts capture");
    }
    row.querySelector(".status").textContent = status.join(" / ");
    row.querySelector(".status").title = status.join(" / ");

    const openTab = row.querySelector(".open-tab");
    openTab.hidden = tab.tabId === playerTabId;
    openTab.setAttribute("aria-label", `Go to ${tab.title}`);
    openTab.title = `${tab.title} — ${status.join(" / ")}`;
    openTab.addEventListener("click", async () => {
      if (await command("focus", { tabId: tab.tabId })) window.close();
    });

    const volume = row.querySelector(".volume");
    const output = row.querySelector(".volume-value");
    volume.value = Math.round((managed?.volume ?? 1) * 100);
    volume.disabled = !managed;
    volume.setAttribute("aria-label", `${tab.title} volume`);
    output.textContent = `${volume.value}%`;
    volume.addEventListener("input", () => { output.textContent = `${volume.value}%`; });
    volume.addEventListener("change", () => command("set-tab", {
      tabId: tab.tabId, volume: Number(volume.value) / 100, muted: managed.muted,
    }));

    const mute = row.querySelector(".mute");
    mute.setAttribute("aria-label", `${muted ? "Unmute" : "Mute"} ${tab.title}`);
    mute.title = muted ? "Unmute" : "Mute";
    mute.querySelector(".sound-waves").toggleAttribute("hidden", muted);
    mute.querySelector(".mute-slash").toggleAttribute("hidden", !muted);
    mute.addEventListener("click", () => command(managed ? "set-tab" : "native-mute", {
      tabId: tab.tabId, muted: !muted, ...(managed ? { volume: managed.volume } : {}),
    }));
    const pin = row.querySelector(".pin");
    pin.disabled = !managed;
    pin.setAttribute("aria-pressed", String(pinned));
    pin.setAttribute("aria-label", `${pinned ? "Unpin" : "Pin"} ${tab.title}`);
    pin.title = pinned ? "Unpin" : "Pin";
    pin.addEventListener("click", () => command("pin", { tabId: tab.tabId, pinned: !pinned }));
    const capture = row.querySelector(".capture");
    capture.toggleAttribute("data-managed", Boolean(managed));
    const captureAction = managed ? "Stop managing" : "Enable audio";
    const switchTab = !managed && !activeTab;
    capture.setAttribute("aria-label", switchTab
      ? `Switch to ${tab.title} and reopen Focus Duck to enable audio`
      : `${captureAction} ${tab.title}`);
    capture.querySelector(".capture-start").toggleAttribute("hidden", Boolean(managed));
    capture.querySelector(".capture-stop").toggleAttribute("hidden", !managed);
    capture.disabled = !managed && (!tab.capturable || muted);
    capture.title = captureAction;
    capture.addEventListener("click", async () => {
      if (switchTab) {
        if (await command("focus", { tabId: tab.tabId })) window.close();
      } else {
        await command(managed ? "stop" : "start", { tabId: tab.tabId });
      }
    });
    (tab.tabId === playerTabId ? playerFragment : fragment).append(row);
  }
  $("#tabs").replaceChildren(fragment);
  $("#player-tab").replaceChildren(playerFragment);
  $("#tabs").scrollTop = scrollTop;
  if (activeTabId && activeControl) {
    const replacement = document.querySelector(
      `.tab[data-tab-id="${activeTabId}"] .${activeControl}`,
    );
    replacement?.focus({ preventScroll: true });
  }
  renderedState = nextRenderedState;
}

function updateSettings() {
  if (!state) return;
  command("settings", {
    settings: {
      enabled: $("#enabled").checked,
      duckLevel: Number($("#duck-level").value) / 100,
      attackMs: Number($("#attack").value),
      releaseMs: Number($("#release").value),
    },
  });
}

$("#duck-level").addEventListener("input", () => {
  $("#duck-value").textContent = `${$("#duck-level").value}%`;
});
$("#settings-toggle").addEventListener("click", () => {
  const expanded = $("#settings-toggle").getAttribute("aria-expanded") === "true";
  $("#settings-toggle").setAttribute("aria-expanded", String(!expanded));
  $("#settings").hidden = expanded;
});
function setTabsExpanded(expanded) {
  tabsExpanded = expanded;
  $("#tabs-toggle").setAttribute("aria-expanded", String(expanded));
  $("#tab-list").hidden = !expanded;
  if (expanded) $("#tabs").scrollTop = collapsedTabsScrollTop;
}

$("#tabs-toggle").addEventListener("click", async () => {
  if (tabsExpanded) collapsedTabsScrollTop = $("#tabs").scrollTop;
  setTabsExpanded(!tabsExpanded);
  try {
    await chrome.storage.local.set({ tabsExpanded });
    storageError = null;
    showError(state?.error || storageError);
  } catch (error) {
    storageError = error.message;
    showError(state?.error || storageError);
  }
});
for (const selector of ["#enabled", "#duck-level", "#attack", "#release"]) {
  $(selector).addEventListener("change", updateSettings);
}

async function refresh() {
  if (busy || document.activeElement?.matches('input[type="range"], select')) return;
  try {
    state = await request("snapshot");
    render();
  } catch (error) {
    showError(error.message);
  }
}

async function trackPopupFocus() {
  const browserWindow = await chrome.windows.getCurrent();
  const port = chrome.runtime.connect({ name: "popup-focus" });
  const publishFocus = () => port.postMessage({
    windowId: browserWindow.id,
    focused: document.hasFocus(),
  });
  window.addEventListener("focus", publishFocus);
  window.addEventListener("blur", publishFocus);
  port.onDisconnect.addListener(() => {
    window.removeEventListener("focus", publishFocus);
    window.removeEventListener("blur", publishFocus);
    const error = chrome.runtime.lastError;
    if (error) showError(error.message);
  });
  publishFocus();
}

async function loadTabsListPreference() {
  try {
    const stored = await chrome.storage.local.get("tabsExpanded");
    if (typeof stored.tabsExpanded === "boolean") tabsExpanded = stored.tabsExpanded;
  } catch (error) {
    storageError = error.message;
  }
  setTabsExpanded(tabsExpanded);
}

try {
  await loadTabsListPreference();
  await trackPopupFocus();
  await refresh();
  const activeTab = state?.tabs.find((tab) => tab.tabId === state.activeTabId);
  if (activeTab && !activeTab.managed && activeTab.capturable && !activeTab.nativeMuted) {
    await command("start-if-unmanaged", { tabId: activeTab.tabId });
  }
  setInterval(refresh, 1000);
} catch (error) {
  showError(error.message);
}
