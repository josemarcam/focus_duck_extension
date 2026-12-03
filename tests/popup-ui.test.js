import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const popupUrl = pathToFileURL(fileURLToPath(new URL("../src/infra/popup.html", import.meta.url))).href;
let browser;

before(async () => {
  browser = await chromium.launch({
    headless: true,
    args: ["--allow-file-access-from-files"],
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" }),
  });
});

after(async () => {
  await browser?.close();
});

async function openPopup(t, height, tabCount = 5, options = {}) {
  const page = await browser.newPage({ viewport: { width: 410, height } });
  t.after(() => page.close());
  await page.addInitScript(({ count, options }) => {
    const managed = { muted: false, audible: true, ducked: false, gain: 1, volume: 1 };
    const state = {
      settings: { enabled: true, duckLevel: 0.2, attackMs: 120, releaseMs: 350 },
      activeTabId: 1, focusedTabId: 1, pinnedTabId: options.pinned ? 2 : null, error: null,
      tabs: Array.from({ length: count }, (_, index) => ({
        tabId: index + 1, title: `Tab ${index + 1}`, audible: true,
        nativeMuted: index === 0 && Boolean(options.muted),
        capturable: index !== 0 || !options.restricted,
        managed: index === 2 || (index === 0 && options.unmanaged) ? null : { ...managed },
      })),
    };
    window.commands = [];
    window.snapshotCount = 0;
    window.storageValues = { tabsExpanded: options.tabsExpanded };
    window.storageWrites = [];
    window.close = () => { window.popupClosed = true; };
    window.chrome = {
      windows: { getCurrent: async () => ({ id: 1 }) },
      storage: {
        local: {
          get: async (key) => ({ [key]: window.storageValues[key] }),
          set: async (values) => {
            Object.assign(window.storageValues, values);
            window.storageWrites.push(values);
          },
        },
      },
      runtime: {
        connect: () => ({ postMessage() {}, onDisconnect: { addListener() {} } }),
        sendMessage: async (message) => {
          if (message.action === "snapshot") window.snapshotCount++;
          if (message.action === "start-if-unmanaged" && options.failStart) {
            window.commands.push(message);
            state.error = "Capture denied";
            return { ok: false, error: state.error };
          }
          if (message.action === "pin") {
            state.pinnedTabId = message.pinned ? message.tabId : null;
          } else if (message.action === "set-tab" || message.action === "native-mute") {
            const tab = state.tabs.find((item) => item.tabId === message.tabId);
            if (message.action === "set-tab") {
              tab.managed.muted = message.muted;
              tab.managed.volume = message.volume;
            } else {
              tab.nativeMuted = message.muted;
            }
          } else if (message.action === "start" || message.action === "start-if-unmanaged" || message.action === "stop") {
            const tab = state.tabs.find((item) => item.tabId === message.tabId);
            tab.managed = message.action === "stop" ? null : { ...managed };
          } else if (message.action === "focus") {
            state.activeTabId = message.tabId;
            state.focusedTabId = message.tabId;
          } else if (message.action !== "snapshot") {
            throw new Error(`Unexpected popup command: ${message.action}`);
          }
          if (message.action !== "snapshot") window.commands.push(message);
          return { ok: true, data: state };
        },
      },
    };
  }, { count: tabCount, options });
  await page.goto(popupUrl);
  await page.locator("#player-tab .tab").waitFor();
  return page;
}

async function layout(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const { top, bottom, height } = document.querySelector(selector).getBoundingClientRect();
      return { top, bottom, height };
    };
    const list = document.querySelector("#tabs");
    const listRect = list.getBoundingClientRect();
    return {
      body: rect("body"),
      main: rect("main"),
      heading: rect(".list-heading"),
      player: rect(".player"),
      footer: rect("footer"),
      list: { top: listRect.top, bottom: listRect.bottom },
      cards: [...list.querySelectorAll(".tab")].map((card) => {
        const { top, bottom } = card.getBoundingClientRect();
        return { top, bottom };
      }),
      scrollable: list.scrollHeight > list.clientHeight,
    };
  });
}

test("popup requests its full fixed height even with a short initial viewport", async (t) => {
  const page = await openPopup(t, 260);
  const { body, main, heading, player, footer } = await layout(page);
  assert.equal(body.height, 580);
  assert.ok(heading.bottom <= main.bottom);
  assert.ok(main.bottom <= player.top);
  assert.ok(player.bottom <= footer.top);
  assert.equal(footer.bottom, body.bottom);
});

test("three tab cards fit above the player and extra tabs scroll", async (t) => {
  const page = await openPopup(t, 580);
  const { body, main, heading, player, footer, list, cards, scrollable } = await layout(page);
  assert.equal(body.height, 580);
  assert.equal(cards.length, 4);
  assert.ok(heading.bottom <= list.top);
  assert.ok(list.bottom <= main.bottom);
  assert.ok(main.bottom <= player.top);
  assert.ok(player.bottom <= footer.top);
  assert.equal(cards.filter((card) => card.top >= list.top && card.bottom <= list.bottom + 0.5).length, 3);
  assert.ok(scrollable);
});

test("collapsing the tab list shrinks the popup and preserves scroll", async (t) => {
  const page = await openPopup(t, 580, 7);
  const toggle = page.getByRole("button", { name: "Your tabs" });
  const initial = await layout(page);
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  await page.locator("#tabs").evaluate((element) => { element.scrollTop = 100; });
  const scrollTop = await page.locator("#tabs").evaluate((element) => element.scrollTop);
  assert.ok(scrollTop > 0);
  await toggle.focus();
  await page.keyboard.press("Enter");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#tab-list").isVisible(), false);
  assert.equal(await page.locator("#player-tab .tab").isVisible(), true);
  const collapsed = await layout(page);
  assert.ok(collapsed.body.height < initial.body.height);
  assert.ok(collapsed.main.bottom <= collapsed.player.top);
  assert.ok(collapsed.player.bottom <= collapsed.footer.top);
  assert.equal(collapsed.footer.bottom, collapsed.body.bottom);
  const snapshots = await page.evaluate(() => window.snapshotCount);
  await page.waitForFunction((count) => window.snapshotCount > count, snapshots);
  assert.equal(await page.locator("#tab-list").isVisible(), false);
  await page.setViewportSize({ width: 410, height: Math.ceil(collapsed.body.height) });
  await page.keyboard.press("Space");
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator("#tab-list").isVisible(), true);
  assert.equal(await page.locator("#tabs").evaluate((element) => element.scrollTop), scrollTop);
  assert.equal((await layout(page)).body.height, initial.body.height);
  assert.equal((await layout(page)).player.top, initial.player.top);
});

test("tab list collapsed state is restored and saved", async (t) => {
  const page = await openPopup(t, 580, 5, { tabsExpanded: false });
  const toggle = page.getByRole("button", { name: "Your tabs" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator("#tab-list").isVisible(), false);
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.deepEqual(await page.evaluate(() => window.storageWrites), [{ tabsExpanded: true }]);
});

test("collapsed popup grows for settings without clipping the player", async (t) => {
  const page = await openPopup(t, 260);
  await page.getByRole("button", { name: "Your tabs" }).click();
  const compact = await layout(page);
  assert.ok(compact.body.height > 260);
  await page.getByRole("button", { name: "Settings" }).click();
  const withSettings = await layout(page);
  assert.ok(withSettings.body.height > compact.body.height);
  assert.ok(withSettings.body.height <= 600);
  assert.ok(withSettings.main.bottom <= withSettings.player.top);
  assert.ok(withSettings.player.bottom <= withSettings.footer.top);
  assert.equal(withSettings.footer.bottom, withSettings.body.bottom);
});

test("section dividers have visible rounded ends", async (t) => {
  const page = await openPopup(t, 580);
  const dividers = await page.evaluate(() =>
    [["header", "::after"], [".player", "::before"], ["footer", "::before"]].map(([selector, pseudo]) => {
      const style = getComputedStyle(document.querySelector(selector), pseudo);
      return {
        content: style.content,
        left: parseFloat(style.left),
        right: parseFloat(style.right),
        height: parseFloat(style.height),
        leftRadius: parseFloat(style.borderTopLeftRadius),
        rightRadius: parseFloat(style.borderTopRightRadius),
        color: style.backgroundColor,
      };
    }));
  for (const divider of dividers) {
    assert.notEqual(divider.content, "none");
    assert.ok(divider.left > 0 && divider.right > 0);
    assert.ok(divider.height > 0 && divider.leftRadius >= divider.height / 2);
    assert.ok(divider.rightRadius >= divider.height / 2);
    assert.notEqual(divider.color, "rgba(0, 0, 0, 0)");
  }
});

test("settings and pinning preserve the popup and player position", async (t) => {
  const page = await openPopup(t, 580);
  const initial = await layout(page);
  await page.locator('#tabs .tab[data-tab-id="2"] .pin').click();
  assert.equal(await page.locator("#player-tab .tab").getAttribute("data-tab-id"), "2");
  assert.equal(await page.locator("#player-tab .pin").getAttribute("aria-pressed"), "true");
  await page.locator("#player-tab .pin").click();
  assert.equal(await page.locator("#player-tab .tab").getAttribute("data-tab-id"), "1");
  await page.locator("#settings-toggle").click();
  const expanded = await layout(page);
  assert.equal(expanded.body.height, initial.body.height);
  assert.equal(expanded.player.top, initial.player.top);
  assert.ok(expanded.main.bottom <= expanded.player.top);
  assert.ok(expanded.player.bottom <= expanded.footer.top);
});

test("tab controls use accessible icons and a full-width volume row", async (t) => {
  const page = await openPopup(t, 580);
  for (const selector of ['#player-tab .tab', '#tabs .tab[data-tab-id="2"]']) {
    const card = page.locator(selector);
    assert.equal(await card.locator(".pin svg").count(), 1);
    assert.equal(await card.locator(".mute svg").count(), 1);
    assert.equal(await card.locator(".capture svg").count(), 1);
    assert.equal((await card.locator(".pin").textContent()).trim(), "");
    assert.equal((await card.locator(".capture").textContent()).trim(), "");
    const geometry = await card.evaluate((element) => {
      const rect = (selector) => element.querySelector(selector).getBoundingClientRect();
      const cardRect = element.getBoundingClientRect();
      const heading = rect(".tab-heading");
      const mute = rect(".mute");
      const pin = rect(".pin");
      const volume = rect(".volume");
      return {
        cardWidth: cardRect.width, volumeWidth: volume.width,
        headingTop: heading.top, headingBottom: heading.bottom,
        muteTop: mute.top, muteBottom: mute.bottom, muteRight: mute.right,
        pinTop: pin.top, pinBottom: pin.bottom, pinLeft: pin.left, pinRight: pin.right,
        headingRight: heading.right, volumeTop: volume.top,
      };
    });
    assert.ok(geometry.volumeWidth >= geometry.cardWidth * 0.75);
    assert.ok(geometry.volumeTop >= geometry.headingBottom);
    assert.ok(geometry.muteTop >= geometry.headingTop && geometry.muteBottom <= geometry.headingBottom);
    assert.ok(geometry.pinTop >= geometry.headingTop && geometry.pinBottom <= geometry.headingBottom);
    assert.ok(geometry.muteRight <= geometry.pinLeft);
    assert.ok(Math.abs(geometry.pinRight - geometry.headingRight) < 1);
  }
  assert.equal(await page.getByRole("button", { name: "Go to tab", exact: true }).count(), 0);

  await page.getByRole("button", { name: "Mute Tab 1" }).click();
  assert.equal(await page.getByRole("button", { name: "Unmute Tab 1" }).count(), 1);
  assert.equal(await page.locator("#player-tab .mute-slash").isVisible(), true);
  await page.getByRole("button", { name: "Unmute Tab 1" }).click();
  assert.equal(await page.locator("#player-tab .sound-waves").isVisible(), true);
  await page.getByRole("button", { name: "Mute Tab 3" }).click();
  assert.equal(await page.getByRole("button", { name: "Unmute Tab 3" }).count(), 1);
  const commands = await page.evaluate(() => window.commands);
  assert.deepEqual(commands.map(({ action, tabId, muted }) => ({ action, tabId, muted })), [
    { action: "set-tab", tabId: 1, muted: true },
    { action: "set-tab", tabId: 1, muted: false },
    { action: "native-mute", tabId: 3, muted: true },
  ]);
});

test("every icon button has a tooltip", async (t) => {
  const page = await openPopup(t, 580);
  const iconButtons = page.locator("button:has(svg)");
  const count = await iconButtons.count();
  assert.ok(count > 0);
  for (let index = 0; index < count; index++) {
    const title = await iconButtons.nth(index).getAttribute("title");
    assert.ok(title?.trim(), `Icon button ${index} should have a tooltip`);
  }
  assert.equal(await page.locator("#tabs-toggle").getAttribute("title"), "Your tabs");
  assert.equal(await page.locator("#player-tab .mute").getAttribute("title"), "Mute");
  assert.equal(await page.locator("#player-tab .pin").getAttribute("title"), "Pin");
  assert.equal(await page.locator("#player-tab .capture").getAttribute("title"), "Stop managing");
  assert.equal(await page.locator('#tabs .tab[data-tab-id="3"] .capture').getAttribute("title"), "Enable audio");
});

test("audio management icon starts and stops capture with clear states", async (t) => {
  const page = await openPopup(t, 580);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const background = async (selector) => page.locator(selector).evaluate((element) =>
    getComputedStyle(element).backgroundColor);
  await page.mouse.move(0, 0);
  const activeColor = await background("#player-tab .capture");
  const inactiveColor = await background('#tabs .tab[data-tab-id="3"] .capture');
  assert.notEqual(activeColor, inactiveColor);
  const player = page.locator("#player-tab");
  assert.equal(await player.getByRole("button", { name: "Stop managing Tab 1" }).count(), 1);
  assert.equal(await player.locator(".capture-stop").isVisible(), true);
  assert.equal(await player.locator(".capture-start").isVisible(), false);
  await player.getByRole("button", { name: "Stop managing Tab 1" }).click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(20);
  assert.equal(await background("#player-tab .capture"), inactiveColor);
  assert.equal(await player.getByRole("button", { name: "Enable audio Tab 1" }).count(), 1);
  assert.equal(await player.locator(".capture-start").isVisible(), true);
  assert.equal(await player.locator(".capture-stop").isVisible(), false);
  assert.equal(await player.locator(".pin").isDisabled(), true);
  await player.getByRole("button", { name: "Enable audio Tab 1" }).click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(20);
  assert.equal(await background("#player-tab .capture"), activeColor);
  assert.equal(await player.getByRole("button", { name: "Stop managing Tab 1" }).count(), 1);
  assert.equal(await player.locator(".pin").isEnabled(), true);
  assert.deepEqual((await page.evaluate(() => window.commands)).map(({ action, tabId }) => ({ action, tabId })), [
    { action: "stop", tabId: 1 },
    { action: "start", tabId: 1 },
  ]);
  const otherCapture = page.getByRole("button", { name: "Switch to Tab 3 and reopen Focus Duck to enable audio" });
  assert.equal(await otherCapture.isEnabled(), true);
  assert.equal(await otherCapture.getAttribute("title"), "Enable audio");
});

test("opening the popup automatically manages an eligible current tab once", async (t) => {
  const page = await openPopup(t, 580, 5, { unmanaged: true });
  await page.getByRole("button", { name: "Stop managing Tab 1" }).waitFor();
  assert.deepEqual((await page.evaluate(() => window.commands)).map(({ action, tabId }) => ({ action, tabId })), [
    { action: "start-if-unmanaged", tabId: 1 },
  ]);
  await page.waitForTimeout(1200);
  assert.equal((await page.evaluate(() => window.commands)).length, 1);
});

test("automatic start uses the active tab even when another tab is pinned", async (t) => {
  const page = await openPopup(t, 580, 5, { unmanaged: true, pinned: true });
  await page.getByRole("button", { name: "Stop managing Tab 1" }).waitFor();
  assert.equal(await page.locator("#player-tab .tab").getAttribute("data-tab-id"), "2");
  assert.deepEqual((await page.evaluate(() => window.commands)).map(({ action, tabId }) => ({ action, tabId })), [
    { action: "start-if-unmanaged", tabId: 1 },
  ]);
});

test("automatic capture errors remain visible", async (t) => {
  const page = await openPopup(t, 580, 5, { unmanaged: true, failStart: true });
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByRole("alert").textContent(), "Capture denied");
  assert.equal(await page.getByRole("button", { name: "Enable audio Tab 1" }).count(), 1);
});

test("opening the popup leaves managed, muted, and restricted tabs unchanged", async (t) => {
  for (const options of [{}, { unmanaged: true, muted: true }, { unmanaged: true, restricted: true }]) {
    const page = await openPopup(t, 580, 5, options);
    await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => window.commands), []);
  }
});

test("enabling another tab switches to it without attempting capture", async (t) => {
  const page = await openPopup(t, 580);
  await page.getByRole("button", { name: "Switch to Tab 3 and reopen Focus Duck to enable audio" }).click();
  await page.waitForFunction(() => window.popupClosed);
  assert.deepEqual((await page.evaluate(() => window.commands)).map(({ action, tabId }) => ({ action, tabId })), [
    { action: "focus", tabId: 3 },
  ]);
});

test("tab cards animate on hover and clicking their content switches tabs", async (t) => {
  const page = await openPopup(t, 580);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const card = page.locator('#tabs .tab[data-tab-id="2"]');
  await page.mouse.move(0, 0);
  const before = await card.evaluate((element) => ({
    background: getComputedStyle(element).backgroundColor,
    rect: element.getBoundingClientRect().toJSON(),
  }));
  const title = await card.locator("h3").boundingBox();
  await page.mouse.move(title.x + 5, title.y + title.height / 2);
  await page.waitForFunction((background) =>
    getComputedStyle(document.querySelector('#tabs .tab[data-tab-id="2"]')).backgroundColor !== background,
  before.background);
  const hovered = await card.evaluate((element) => ({
    background: getComputedStyle(element).backgroundColor,
    rect: element.getBoundingClientRect().toJSON(),
  }));
  assert.notEqual(hovered.background, before.background);
  assert.deepEqual(hovered.rect, before.rect);
  await page.mouse.click(title.x + 5, title.y + title.height / 2);
  await page.waitForFunction(() => window.popupClosed);
  assert.deepEqual((await page.evaluate(() => window.commands)).map(({ action, tabId }) => ({ action, tabId })), [
    { action: "focus", tabId: 2 },
  ]);
});

test("periodic refresh preserves tab cards and their hover state", async (t) => {
  const page = await openPopup(t, 580);
  const card = page.locator('#tabs .tab[data-tab-id="2"]');
  await card.evaluate((element) => { window.cardBeforeRefresh = element; });
  const snapshots = await page.evaluate(() => window.snapshotCount);
  const title = await card.locator("h3").boundingBox();
  await page.mouse.move(title.x + 5, title.y + title.height / 2);
  await page.waitForFunction((count) => window.snapshotCount > count, snapshots);
  assert.equal(await card.evaluate((element) => element === window.cardBeforeRefresh), true);
  assert.equal(await card.evaluate((element) => element.matches(":hover")), true);
});

test("tab navigation supports the keyboard without intercepting volume controls", async (t) => {
  const page = await openPopup(t, 580);
  const card = page.locator('#tabs .tab[data-tab-id="2"]');
  await card.locator(".volume").click({ position: { x: 25, y: 8 } });
  assert.equal((await page.evaluate(() => window.commands))[0].action, "set-tab");
  assert.equal(await page.evaluate(() => Boolean(window.popupClosed)), false);
  await card.getByRole("button", { name: "Go to Tab 2" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.popupClosed);
  assert.deepEqual((await page.evaluate(() => window.commands)).map(({ action, tabId }) => ({ action, tabId })), [
    { action: "set-tab", tabId: 2 },
    { action: "focus", tabId: 2 },
  ]);
});
