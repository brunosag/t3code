import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";
import {
  startStatusNotifierItem,
  type StatusNotifierMenuEntry,
} from "./LinuxStatusNotifierItem.ts";

class DesktopTrayCreateError extends Schema.TaggedError<DesktopTrayCreateError>()(
  "DesktopTrayCreateError",
  { platform: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    const reason = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Could not create the desktop tray on ${this.platform}: ${reason}`;
  }
}

export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    readonly isActive: Effect.Effect<boolean>;
    /** Applies the saved "Keep running in tray" choice. */
    readonly initialize: Effect.Effect<void>;
    /** Closing the window hides it instead, while the tray shows. The app keeps running either way. */
    readonly keepRunning: (enabled: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopTray") {}

const { logWarning } = makeComponentLogger("desktop-tray");
const SYMBOLIC_ICON_NAME = "t3code-tray-symbolic";

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const app = yield* ElectronApp.ElectronApp;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const state = yield* DesktopState.DesktopState;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const active = yield* Ref.make(false);
  const hideOnClose = yield* Ref.make(false);
  // A hidden window needs a tray icon to come back from.
  const syncCloseToTray = Effect.gen(function* () {
    yield* Ref.set(state.closeToTray, (yield* Ref.get(hideOnClose)) && (yield* Ref.get(active)));
  });
  const setActive = (value: boolean) =>
    Ref.set(active, value).pipe(Effect.andThen(syncCloseToTray));
  const configured = yield* Ref.make(false);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const open = () => {
    void runPromise(
      Effect.gen(function* () {
        if (yield* Ref.get(state.quitting)) return;
        yield* desktopWindow.activate;
      }).pipe(Effect.catchCause((cause) => logWarning("failed to open the window", { cause }))),
    );
  };

  // Windows colors the taskbar independently of the app theme.
  const prefersDarkIcon = () =>
    environment.platform === "win32"
      ? Electron.nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
      : Electron.nativeTheme.shouldUseDarkColors;

  const menu: ReadonlyArray<StatusNotifierMenuEntry> = [
    { label: "Open T3 Code", click: open },
    { type: "separator" },
    { label: "Quit T3 Code", click: () => void runPromise(app.quit) },
  ];

  const configureElectronTray = Effect.gen(function* () {
    const iconPath = yield* assets.resolveResourcePath("trayTemplate.png");
    const whiteIconPath =
      environment.platform === "darwin"
        ? iconPath
        : yield* assets.resolveResourcePath("trayWhite.png");
    if (Option.isNone(iconPath) || Option.isNone(whiteIconPath)) {
      yield* logWarning("tray icon unavailable; keeping the normal window close behavior");
      return;
    }

    let dark = prefersDarkIcon();
    const { tray, lightIcon, darkIcon } = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const loadIcon = (path: string) => {
            const source = Electron.nativeImage.createFromPath(path);
            if (source.isEmpty()) throw new Error("The tray icon is empty.");
            // Preserve the wordmark's proportions and keep the D-Bus payload small.
            return environment.platform === "linux" ? source.resize({ width: 24 }) : source;
          };
          const lightIcon = loadIcon(iconPath.value);
          const darkIcon =
            environment.platform === "darwin" ? lightIcon : loadIcon(whiteIconPath.value);
          if (environment.platform === "darwin") lightIcon.setTemplateImage(true);
          const tray = new Electron.Tray(dark ? darkIcon : lightIcon);
          try {
            tray.setToolTip(environment.displayName);
            tray.setContextMenu(Electron.Menu.buildFromTemplate([...menu]));
            // macOS opens the context menu on click; other platforms emit an
            // activation that can reopen the main window directly.
            if (environment.platform !== "darwin") tray.on("click", open);
            return { tray, lightIcon, darkIcon };
          } catch (cause) {
            tray.destroy();
            throw cause;
          }
        },
        catch: (cause) => new DesktopTrayCreateError({ platform: environment.platform, cause }),
      }),
      ({ tray }) => Effect.sync(() => tray.destroy()).pipe(Effect.ensuring(setActive(false))),
    );
    yield* setActive(true);
    if (environment.platform !== "darwin") {
      const update = () => {
        if (prefersDarkIcon() === dark) return;
        dark = !dark;
        try {
          tray.setImage(dark ? darkIcon : lightIcon);
        } catch (cause) {
          void runPromise(logWarning("failed to update the tray icon", { cause }));
        }
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => Electron.nativeTheme.on("updated", update)),
        () => Effect.sync(() => Electron.nativeTheme.removeListener("updated", update)),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("tray unavailable; keeping normal window close behavior", { cause }),
    ),
  );

  // Linux panels recolor and scale a symbolic icon like their own, so it
  // follows the panel's theme; Electron's tray can only send them pixmaps.
  const configureStatusNotifier = Effect.gen(function* () {
    const source = yield* assets.resolveResourcePath("tray-symbolic.svg");
    if (Option.isNone(source)) return false;
    // Packaged resources live in app.asar, which the panel cannot read.
    const iconThemePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-tray-" });
    yield* fileSystem.writeFileString(
      path.join(iconThemePath, `${SYMBOLIC_ICON_NAME}.svg`),
      yield* fileSystem.readFileString(source.value),
    );
    const start = Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          startStatusNotifierItem({
            id: "t3code",
            title: environment.displayName,
            iconThemePath,
            iconName: SYMBOLIC_ICON_NAME,
            menu,
            activate: open,
          }),
        catch: (cause) => new DesktopTrayCreateError({ platform: environment.platform, cause }),
      }),
      (close) => Effect.sync(close).pipe(Effect.ensuring(setActive(false))),
    ).pipe(Effect.andThen(setActive(true)));
    const started = yield* start.pipe(
      Effect.as(true),
      Effect.catch((error) =>
        logWarning("status notifier unavailable; retrying", { error: error.message }).pipe(
          Effect.as(false),
        ),
      ),
    );
    // Registration has failed right after update relaunches, and GNOME shows
    // no Electron tray at all, so retry before settling for it.
    if (!started) {
      yield* start.pipe(
        Effect.retry({ schedule: Schedule.exponential("1 second"), times: 4 }),
        Effect.catchCause((cause) =>
          logWarning("status notifier unavailable; using the Electron tray", { cause }).pipe(
            Effect.andThen(configureElectronTray),
          ),
        ),
        Effect.forkScoped,
      );
    }
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("status notifier unavailable; using the Electron tray", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const configure = Effect.gen(function* () {
    if (yield* Ref.getAndSet(configured, true)) return;
    yield* Effect.addFinalizer(() => Ref.set(configured, false));
    if (environment.platform === "linux" && (yield* configureStatusNotifier)) return;
    yield* configureElectronTray;
  }).pipe(Effect.withSpan("desktop.tray.configure"));

  const keepRunning = (enabled: boolean) =>
    Ref.set(hideOnClose, enabled).pipe(Effect.andThen(syncCloseToTray));

  return DesktopTray.of({
    configure,
    isActive: Ref.get(active),
    initialize: clientSettings.get.pipe(
      Effect.flatMap((stored) =>
        keepRunning(Option.isSome(stored) && stored.value.keepRunningInTray),
      ),
      Effect.catch((error) =>
        logWarning("could not read client settings for the tray toggle", {
          message: error.message,
        }),
      ),
      Effect.withSpan("desktop.tray.initialize"),
    ),
    keepRunning,
  });
});

export const layer = Layer.effect(DesktopTray, make);
