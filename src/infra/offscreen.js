import { MixerService } from "../domain/mixer-service.js";
import { AudioMixer } from "./audio-mixer.js";

function reportError(error) {
  console.error("Focus Duck audio error:", error);
  chrome.runtime.sendMessage({
    target: "background", action: "audio-error", error: error.message,
  }).catch((deliveryError) => console.error("Cannot report audio error:", deliveryError));
}

const audio = new AudioMixer({
  createContext: () => new AudioContext(),
  getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  onActivity: (tabId, active) => service.setActivity(tabId, active),
  onEnded: (tabId) => service.stop(tabId),
  onError: reportError,
});
const service = new MixerService(audio);
let queue = Promise.resolve();

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "offscreen" || sender.id !== chrome.runtime.id || sender.tab) {
    return false;
  }
  const operation = queue.then(async () => {
    switch (message.action) {
      case "start":
        await service.start(message.tabId, message.streamId);
        break;
      case "stop":
        service.stop(message.tabId);
        break;
      case "set-tab":
        service.setTab(message.tabId, message);
        break;
      case "sync":
        service.sync(message.focusedTabId, message.settings);
        break;
      case "snapshot":
        break;
      default:
        throw new Error("Unknown audio command.");
    }
    return service.snapshot();
  });
  queue = operation.catch(() => {});
  operation.then(
    (data) => respond({ ok: true, data }),
    (error) => {
      reportError(error);
      respond({ ok: false, error: error.message });
    },
  );
  return true;
});

setInterval(() => audio.sample(performance.now()), 100);
