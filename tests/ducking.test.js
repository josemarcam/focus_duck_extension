import test from "node:test";
import assert from "node:assert/strict";
import { calculateMix, DEFAULT_SETTINGS, validateSettings } from "../src/domain/ducking.js";
import { ActivityDetector } from "../src/domain/activity-detector.js";
import { MixerService } from "../src/domain/mixer-service.js";

const tabs = [
  { tabId: 1, volume: 0.8, muted: false, audible: true },
  { tabId: 2, volume: 0.5, muted: false, audible: true },
  { tabId: 3, volume: 1, muted: true, audible: true },
];

test("focused sound attenuates background base volumes without altering mute", () => {
  const mix = calculateMix(tabs, 1, DEFAULT_SETTINGS);
  assert.deepEqual(mix.map((tab) => tab.gain), [0.8, 0.1, 0]);
  assert.deepEqual(mix.map((tab) => tab.ducked), [false, true, false]);
  assert.equal(tabs[1].volume, 0.5);
});

test("silent, unmanaged, unfocused, muted, and zero-volume priority restore base volumes", () => {
  for (const focusedId of [null, 99, 3]) {
    assert.deepEqual(calculateMix(tabs, focusedId, DEFAULT_SETTINGS).map((tab) => tab.gain), [0.8, 0.5, 0]);
  }
  for (const change of [{ audible: false }, { volume: 0 }, { muted: true }]) {
    const modified = [{ ...tabs[0], ...change }, ...tabs.slice(1)];
    assert.equal(calculateMix(modified, 1, DEFAULT_SETTINGS)[1].gain, 0.5);
  }
});

test("focus switching moves priority; bypass and zero-percent ducking work", () => {
  assert.equal(calculateMix(tabs, 2, DEFAULT_SETTINGS)[0].gain, 0.8 * 0.2);
  assert.deepEqual(calculateMix(tabs, 1, { ...DEFAULT_SETTINGS, enabled: false }).map((tab) => tab.gain), [0.8, 0.5, 0]);
  assert.equal(calculateMix(tabs, 1, { ...DEFAULT_SETTINGS, duckLevel: 0 })[1].gain, 0);
});

test("settings reject non-finite, out-of-range, and incorrectly typed inputs", () => {
  for (const invalid of [
    { enabled: "true" }, { duckLevel: -1 }, { duckLevel: NaN },
    { duckLevel: 1.1 }, { attackMs: 0 }, { releaseMs: Infinity },
  ]) {
    assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, ...invalid }));
  }
});

test("any non-zero sound triggers detection while digital silence retains the 600 ms hold", () => {
  const detector = new ActivityDetector();
  assert.equal(detector.sample(new Float32Array([0, -0]), 0), false);
  assert.equal(detector.sample(new Float32Array([1e-8, -1e-8]), 100), true);
  const sparse = new Float32Array(2048);
  sparse[sparse.length - 1] = -(2 ** -149);
  assert.equal(detector.sample(sparse, 200), true);
  assert.equal(detector.sample([0, 0], 799), true);
  assert.equal(detector.sample([0, 0], 800), false);
  assert.equal(detector.sample(new Float32Array([0, 1e-8]), 900), true);
});

function fixture() {
  const calls = [];
  const service = new MixerService({
    start: async (...args) => calls.push(["start", ...args]),
    stop: (...args) => calls.push(["stop", ...args]),
    setGain: (...args) => calls.push(["gain", ...args]),
  });
  return { service, calls };
}

test("service applies sound changes, focus, volume and bypass through the audio port", async () => {
  const { service, calls } = fixture();
  service.sync(1, DEFAULT_SETTINGS);
  await service.start(1, "stream-1");
  await service.start(2, "stream-2");
  service.setTab(2, { volume: 0.5, muted: false });
  service.setActivity(1, new ActivityDetector().sample(new Float32Array([0, 1e-8]), 100));
  assert.equal(service.snapshot().tabs[1].gain, 0.1);
  assert.deepEqual(calls.at(-1), ["gain", 2, 0.1, { attack: 0.12, release: 0.35 }]);
  service.setTab(1, { volume: 1, muted: true });
  assert.equal(service.snapshot().tabs[1].gain, 0.5);
  service.setTab(1, { volume: 1, muted: false });
  service.sync(1, { ...DEFAULT_SETTINGS, enabled: false });
  assert.equal(service.snapshot().tabs[1].gain, 0.5);
});

test("new background capture starts attenuated; stopping priority restores others", async () => {
  const { service, calls } = fixture();
  service.sync(1, DEFAULT_SETTINGS);
  await service.start(1, "first");
  service.setActivity(1, true);
  await service.start(2, "second");
  assert.deepEqual(calls.find((call) => call[0] === "start" && call[1] === 2), ["start", 2, "second", 0.2]);
  service.stop(1);
  assert.equal(service.snapshot().tabs[0].gain, 1);
  service.setActivity(1, true);
  assert.equal(service.snapshot().tabs.length, 1);
});

test("failed capture leaves no managed tab; invalid controls do not mutate state", async () => {
  const { service } = fixture();
  service.audio.start = async () => { throw new Error("Permission denied"); };
  await assert.rejects(service.start(1, "bad"), /Permission denied/);
  assert.deepEqual(service.snapshot().tabs, []);
  service.audio.start = async () => {};
  await service.start(1, "good");
  await assert.rejects(service.start(1, "again"), /already managed/);
  assert.throws(() => service.setTab(1, { volume: 2, muted: false }), /Volume/);
  assert.throws(() => service.setTab(1, { volume: 0.2, muted: "yes" }), /Mute/);
  assert.throws(() => service.setTab(5, { volume: 1, muted: false }), /Enable/);
  assert.equal(service.snapshot().tabs[0].volume, 1);
});
