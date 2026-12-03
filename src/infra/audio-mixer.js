import { ActivityDetector } from "../domain/activity-detector.js";

export class AudioMixer {
  constructor({ createContext, getUserMedia, onActivity, onEnded, onError }) {
    this.createContext = createContext;
    this.getUserMedia = getUserMedia;
    this.onActivity = onActivity;
    this.onEnded = onEnded;
    this.onError = onError;
    this.context = null;
    this.sessions = new Map();
  }

  async start(tabId, streamId, initialGain) {
    if (this.sessions.has(tabId)) throw new Error("This tab already has an audio stream.");
    this.context ??= this.createContext();
    await this.context.resume();
    if (this.context.state !== "running") {
      throw new Error("Chrome suspended audio playback. Stop and enable this tab again.");
    }
    const stream = await this.getUserMedia({
      audio: {
        mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
      },
      video: false,
    });
    let source;
    let gain;
    let analyser;
    try {
      if (stream.getAudioTracks().length === 0) throw new Error("The tab has no audio track.");
      source = this.context.createMediaStreamSource(stream);
      gain = this.context.createGain();
      analyser = this.context.createAnalyser();
      analyser.fftSize = 2048;
      gain.gain.setValueAtTime(initialGain, this.context.currentTime);
      source.connect(gain);
      gain.connect(this.context.destination);
      // Measure before attenuation so a ducked tab is still detected correctly.
      source.connect(analyser);
      const entry = {
        stream, source, gain, analyser, targetGain: initialGain,
        samples: new Float32Array(analyser.fftSize),
        detector: new ActivityDetector(),
      };
      this.sessions.set(tabId, entry);
      for (const track of stream.getTracks()) {
        track.addEventListener("ended", () => {
          if (this.sessions.get(tabId) === entry) this.onEnded(tabId);
        }, { once: true });
      }
    } catch (error) {
      source?.disconnect();
      gain?.disconnect();
      analyser?.disconnect();
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  setGain(tabId, value, { attack, release }) {
    const entry = this.sessions.get(tabId);
    if (!entry || entry.targetGain === value) return;
    const now = this.context.currentTime;
    const parameter = entry.gain.gain;
    const duration = value < entry.targetGain ? attack : release;
    parameter.cancelAndHoldAtTime(now);
    parameter.linearRampToValueAtTime(value, now + duration);
    entry.targetGain = value;
  }

  stop(tabId) {
    const entry = this.sessions.get(tabId);
    if (!entry) return;
    this.sessions.delete(tabId);
    entry.source.disconnect();
    entry.gain.disconnect();
    entry.analyser.disconnect();
    for (const track of entry.stream.getTracks()) track.stop();
  }

  sample(now) {
    for (const [tabId, entry] of this.sessions) {
      try {
        if (this.context.state !== "running") {
          throw new Error("Audio playback was suspended. Stop and enable this tab again.");
        }
        entry.analyser.getFloatTimeDomainData(entry.samples);
        this.onActivity(tabId, entry.detector.sample(entry.samples, now));
      } catch (error) {
        this.onEnded(tabId);
        this.onError(error);
      }
    }
  }
}
