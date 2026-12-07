// Fork: keyboard shortcuts and media keys for upstream's read aloud player.
import { READ_ALOUD_SPEEDS } from "@t3tools/contracts";
import { getClientSettings, updateClientSettings } from "../hooks/useSettings";
import { readAloudController, seekReadAloudBy } from "../speech/readAloud";
import { type CommandHandler, registerCommands } from "./dispatcher";

const SEEK_SECONDS = 10;

/** Whether a reply is being read, paused, or made into speech. */
export function readAloudLoaded() {
  const { status } = readAloudController.getSnapshot();
  return status === "loading" || status === "playing" || status === "paused";
}

function togglePlayback() {
  if (readAloudController.getSnapshot().status === "paused") void readAloudController.resume();
  else readAloudController.pause();
}

/** Reads message `id` with the saved settings; the chat view's key for its latest reply. */
export function startReadAloud(id: string, markdown: string) {
  const settings = getClientSettings().readAloud;
  if (settings.provider === "off") return false;
  void readAloudController.start(id, markdown, settings);
}

function stepSpeed(direction: -1 | 1) {
  const settings = getClientSettings().readAloud;
  const index = READ_ALOUD_SPEEDS.findIndex((speed) => speed >= settings.speed);
  const current = index === -1 ? READ_ALOUD_SPEEDS.length - 1 : index;
  const speed =
    READ_ALOUD_SPEEDS[Math.min(READ_ALOUD_SPEEDS.length - 1, Math.max(0, current + direction))]!;
  if (speed === settings.speed) return;
  void readAloudController.setSpeed(speed);
  void updateClientSettings({ readAloud: { ...settings, speed } });
}

const control =
  (act: () => void, { repeats = false } = {}): CommandHandler =>
  (event) => {
    if (!readAloudLoaded()) return false;
    event.preventDefault();
    event.stopPropagation();
    if (repeats || !event.repeat) act();
  };

/** Media keys and the system's media controls reach the reading while one is loaded. */
function installMediaSession() {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return () => {};
  const session = navigator.mediaSession;
  const actions: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
    ["play", () => void readAloudController.resume()],
    ["pause", () => readAloudController.pause()],
    ["stop", () => readAloudController.stop()],
    ["seekbackward", (details) => seekReadAloudBy(-(details.seekOffset ?? SEEK_SECONDS))],
    ["seekforward", (details) => seekReadAloudBy(details.seekOffset ?? SEEK_SECONDS)],
  ];
  let owned = false;
  const sync = () => {
    const loaded = readAloudLoaded();
    if (loaded === owned) {
      if (loaded)
        session.playbackState =
          readAloudController.getSnapshot().status === "paused" ? "paused" : "playing";
      return;
    }
    owned = loaded;
    for (const [action, handler] of actions) {
      try {
        session.setActionHandler(action, loaded ? handler : null);
      } catch {
        // Browsers reject actions they don't support.
      }
    }
    session.metadata = loaded
      ? new MediaMetadata({ title: "Read aloud", artist: "T3 Code" })
      : null;
    session.playbackState = loaded
      ? readAloudController.getSnapshot().status === "paused"
        ? "paused"
        : "playing"
      : "none";
  };
  return readAloudController.subscribe(sync);
}

/**
 * Playback keys work on every route, since playback outlives its thread. The chat view takes
 * `readAloud.toggle` first when nothing is loaded, to start the thread's latest reply.
 */
export function installReadAloudCommands(): () => void {
  const unregister = registerCommands(
    {
      "readAloud.toggle": control(togglePlayback),
      "readAloud.stop": control(() => readAloudController.stop()),
      "readAloud.seekBackward": control(() => seekReadAloudBy(-SEEK_SECONDS), { repeats: true }),
      "readAloud.seekForward": control(() => seekReadAloudBy(SEEK_SECONDS), { repeats: true }),
      "readAloud.slower": control(() => stepSpeed(-1)),
      "readAloud.faster": control(() => stepSpeed(1)),
    },
    { context: () => ({ readAloudActive: readAloudLoaded() }) },
  );
  const uninstallMediaSession = installMediaSession();
  return () => {
    unregister();
    uninstallMediaSession();
  };
}
