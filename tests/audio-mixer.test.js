import test from "node:test";
import assert from "node:assert/strict";
import { AudioMixer } from "../src/infra/audio-mixer.js";

function fixture() {
  const connections = [];
  const schedules = [];
  const track = new EventTarget();
  track.stops = 0;
  track.stop = () => { track.stops++; track.dispatchEvent(new Event("ended")); };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const nodes = [];
  function node(kind) {
    const value = {
      kind, disconnected: false,
      connect: (other) => connections.push([kind, other.kind]),
      disconnect() { this.disconnected = true; },
    };
    nodes.push(value);
    return value;
  }
  const context = {
    currentTime: 10, state: "running", destination: { kind: "output" },
    resume: async () => {},
    createMediaStreamSource: () => node("source"),
    createGain: () => Object.assign(node("gain"), {
      gain: {
        setValueAtTime: (...args) => schedules.push(["set", ...args]),
        cancelAndHoldAtTime: (...args) => schedules.push(["hold", ...args]),
        linearRampToValueAtTime: (...args) => schedules.push(["ramp", ...args]),
      },
    }),
    createAnalyser: () => Object.assign(node("analyser"), {
      getFloatTimeDomainData: (samples) => samples.fill(0.02),
    }),
  };
  const activity = [];
  const ended = [];
  const errors = [];
  let constraints;
  const audio = new AudioMixer({
    createContext: () => context,
    getUserMedia: async (value) => { constraints = value; return stream; },
    onActivity: (...args) => activity.push(args),
    onEnded: (tabId) => { ended.push(tabId); audio.stop(tabId); },
    onError: (error) => errors.push(error),
  });
  return { audio, context, track, nodes, connections, schedules, activity, ended, errors, get constraints() { return constraints; } };
}

test("capture replays audio through gain and measures before gain", async () => {
  const f = fixture();
  await f.audio.start(7, "authorized-id", 0.2);
  assert.deepEqual(f.constraints, {
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: "authorized-id" } },
    video: false,
  });
  assert.deepEqual(f.connections, [["source", "gain"], ["gain", "output"], ["source", "analyser"]]);
  assert.deepEqual(f.schedules[0], ["set", 0.2, 10]);
  f.audio.sample(100);
  assert.deepEqual(f.activity, [[7, true]]);
});

test("gain uses attack/release ramps and holds in-flight values on interruption", async () => {
  const f = fixture();
  await f.audio.start(1, "id", 1);
  f.audio.setGain(1, 0.2, { attack: 0.12, release: 0.35 });
  f.audio.setGain(1, 0.2, { attack: 0.12, release: 0.35 });
  f.audio.setGain(1, 1, { attack: 0.12, release: 0.35 });
  assert.deepEqual(f.schedules.slice(1), [
    ["hold", 10], ["ramp", 0.2, 10.12], ["hold", 10], ["ramp", 1, 10.35],
  ]);
});

test("stopping disconnects all nodes and tracks without duplicate ended notification", async () => {
  const f = fixture();
  await f.audio.start(1, "id", 1);
  f.audio.stop(1);
  f.audio.stop(1);
  assert.equal(f.track.stops, 1);
  assert.ok(f.nodes.every((node) => node.disconnected));
  assert.deepEqual(f.ended, []);
  assert.equal(f.audio.sessions.size, 0);
});

test("browser-ended stream cleans up; graph setup failure restores original audio", async () => {
  const f = fixture();
  await f.audio.start(1, "id", 1);
  f.track.dispatchEvent(new Event("ended"));
  assert.deepEqual(f.ended, [1]);
  assert.equal(f.audio.sessions.size, 0);
  const bad = fixture();
  bad.context.createGain = () => { throw new Error("Graph failure"); };
  await assert.rejects(bad.audio.start(1, "id", 1), /Graph failure/);
  assert.equal(bad.track.stops, 1);
  assert.ok(bad.nodes.every((node) => node.disconnected));
  assert.equal(bad.audio.sessions.size, 0);
});

test("suspended audio surfaces an error and releases capture instead of silently muting", async () => {
  const f = fixture();
  f.context.state = "suspended";
  await assert.rejects(f.audio.start(1, "id", 1), /suspended/);
  assert.equal(f.constraints, undefined);
  f.context.state = "running";
  await f.audio.start(1, "id", 1);
  f.context.state = "suspended";
  f.audio.sample(100);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /suspended/);
  assert.equal(f.audio.sessions.size, 0);
});
