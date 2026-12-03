# Focus Duck

A no-build Chrome Manifest V3 extension that manages tab audio locally. Open it
on each tab, set its volume or mute it, and let focused audio duck the background.
No server, recording, analytics, remote code, or uploads.

## Install

1. Open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
2. Select this directory. Chrome **116 or newer** is required.
3. Pin **Focus Duck** to the toolbar.
4. On an unmuted HTTP(S) audio tab, open the popup to start managing it.
5. Repeat on each tab you want to mix. Start playback normally on the websites.

Chrome requires a separate extension invocation on each tab before audio capture
is allowed. The extension deliberately does not claim to automatically capture
all existing or newly opened tabs. Use an unmanaged tab's **Enable audio** icon
to switch to it, then reopen the popup to grant access and start managing it.
All tabs are listed; unmanaged tabs can
be muted using Chrome's native tab mute, but volume and ducking need capture.
Capture controls use the active tab in the last active browser window, independently
of OS-window focus, so opening the extension popup does not disable **Enable audio**.
The player at the bottom shows the pinned tab, or the focused tab when nothing is
pinned. Other tabs remain in the collapsible, scrollable list; select a tab's
card to switch to it. The list's expanded/collapsed state is saved locally, and
collapsing it makes the popup more compact.

## Behavior

- A managed tab in the focused Chrome window has priority **only while it
  produces sound**. An unmanaged, silent, mixer-muted, or zero-volume focused
  tab does not duck anything. Moving focus outside Chrome restores base volumes.
- **Pin** a managed tab to give it ducking priority regardless of focus: while
  pinned, that tab ducks the others whenever it produces sound, even from the
  background or with focus outside Chrome, and real focus is ignored until it
  is unpinned. One tab can be pinned at a time; pinning another tab replaces
  the previous pin. The pin survives service-worker suspension but is released
  when the pinned tab's capture stops or the tab closes.
- A focused extension popup counts as focus on its underlying browser tab.
  Popup focus/blur and closure immediately resync the mixer; closing the popup
  does not require switching tabs to restore priority.
- Sound is detected before the mixer gain: **any non-zero captured sample**
  triggers ducking, with no minimum loudness. Audio is checked every **100 ms**,
  with a **600 ms** silence hold to avoid pumping. Digital silence (all-zero
  samples) does not trigger ducking; even faint background noise can keep it active.
- Background gain is each tab's base volume multiplied by **Background volume**
  (default 20%). Default fade down is **120 ms**, fade back **350 ms**.
- Opening the popup automatically starts managing the current eligible,
  unmuted tab if it is not already managed. It does not change muted or
  restricted tabs. After **Stop managing**, opening the popup on that tab again
  starts managing it again.
- The ducking switch bypasses attenuation, retaining per-tab volume and mute.
  **Stop managing** releases the capture and restores normal browser playback.
  Stop can cause a brief handoff gap and discards that tab's mixer settings.
- Global settings persist locally. Captures, per-tab controls, and activity live
  in the offscreen document and survive service-worker suspension, but not an
  extension reload/browser restart. Re-enable tabs after either.
- Ordinary same-tab navigation normally retains capture; closing a tab releases
  it. Browser-internal pages, extension pages, and file URLs are not supported.
  DRM-protected media and some sites may prohibit capture or return silence.
- Do not use Chrome's native tab mute on managed tabs: use the popup's mixer mute
  instead. Native mute behavior during capture is controlled by Chrome.
- An error appears in the popup and a `!` toolbar badge. Stop/re-enable the tab
  after a stream or AudioContext failure. Unloading the extension releases audio.

## Architecture

Adapted from the supplied FastAPI layered/hexagonal template, without Python,
HTTP routes, SQLAlchemy, or unnecessary persistence abstractions:

```text
manifest.json                  Composition entry points and permissions
src/domain/
  ducking.js                   Pure gain policy, immutable settings, validation
  activity-detector.js         Framework-free sound detection / silence hold
  mixer-service.js             Use cases and audio adapter port
src/infra/
  background.js                Chrome API gateway, serialized commands, settings
  audio-mixer.js               MediaStream / Web Audio adapter
  offscreen.html + .js         Mixer composition root, runtime-message adapter
  popup.html + .js + .css      Thin UI and command adapter
tests/                         Node test runner, fake audio and Chrome adapters
```

Dependencies point inward: infrastructure imports the domain; the domain has
no Chrome, DOM, or Web Audio dependencies. The service owns mixing rules and
accepts an audio port (`start`, `stop`, `setGain`). The worker validates popup
commands and manages capture authorization; the offscreen document owns one
shared audio context and per-tab streams. Chrome service workers cannot run
Web Audio. `USER_MEDIA` keeps the capture document available during silence,
unlike `AUDIO_PLAYBACK`'s 30-second silence timeout. Audio is connected back to
the output because tab capture suppresses Chrome's original playback.

Permissions: `activeTab` / `tabCapture` for user-authorized capture; `offscreen`
for local mixing; `storage` for global settings; `tabs` for the all-tab list and
HTTP(S) eligibility checks. No host permissions or content scripts.

## Validation

The extension itself has no runtime dependencies or build step. For validation,
install the development dependency with Node 20+ and have Google Chrome
installed. Set `CHROME_PATH` if Chrome is not in its standard location.

```sh
npm install
npm test
npm run check
```

The test suite includes headless Chrome layout checks for the popup, including
its initial sizing, tab list, player, and settings. Audio capture and the actual
Chrome extension popup still require the manual smoke test below.

Real Chrome smoke test (capture permission and audible playback require a
browser/user gesture, not just unit tests):

1. Play audio in two unmuted HTTP(S) tabs. Open the popup on the first and check
   it is managed automatically, even if its browser window reports unfocused.
   Use the other tab's **Enable audio** icon to switch to it, then reopen the
   popup and check it is also managed automatically.
2. Focus the sounding tab: the other should fade to 20% of its base volume.
   Open and close the extension popup: the tab should stay focused and ducking
   should continue without a tab switch. Move focus outside Chrome while the
   popup is open: background gains should recover.
3. Lower the focused tab's player volume: even very quiet sound should still
   trigger ducking. Pause it: after about 600 ms of digital silence, background
   audio fades back.
4. Switch focus between managed tabs, to a silent/unmanaged tab, to another
   Chrome window, and outside Chrome. Check that background gains recover.
5. Pin a sounding managed tab, then focus another tab and move focus outside
   Chrome: other tabs should stay ducked. Unpin, stop, or close the pinned tab:
   focus-based ducking should resume.
6. Set background volume to 0%, set a tab's base to 50%, and mute/unmute it.
   Check that ducking never overwrites its base volume or mute.
7. Disable ducking, stop a capture, navigate, and close a managed tab.
   Check normal playback and cleanup; let the worker suspend and repeat.
8. Reload the extension: global settings remain, capture opt-ins reset.
9. Try a restricted page and a capture failure: check explicit error reporting.
   Check silence longer than 30 seconds does not discard managed tabs.

References: [Chrome tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)
and [offscreen documents](https://developer.chrome.com/docs/extensions/reference/api/offscreen).
