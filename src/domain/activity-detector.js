export class ActivityDetector {
  constructor({ silenceMs = 600 } = {}) {
    this.silenceMs = silenceMs;
    this.lastSignalAt = -Infinity;
    this.active = false;
  }

  sample(samples, now) {
    if (samples.some((sample) => sample !== 0)) this.lastSignalAt = now;
    this.active = now - this.lastSignalAt < this.silenceMs;
    return this.active;
  }
}
