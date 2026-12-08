import {
  READ_ALOUD_SPEEDS,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { READ_ALOUD_CHARACTERS_PER_SECOND } from "@t3tools/client-runtime/read-aloud";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import Animated, { FadeInDown, FadeOut } from "react-native-reanimated";

import { ComposerSurface } from "../../components/ComposerSurface";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertReadAloudError } from "./ReadAloudButton";
import { useReadAloudSettings } from "./useReadAloudSettings";
import { useThreadShell } from "../../state/entities";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { ReadAloudTimeline } from "./ReadAloudTimeline";
import { readAloudController } from "./playback";
import { getReadAloudAway, scrollToReadAloud, subscribeReadAloudAway } from "./readAloudFollow";

const BAR_SHAPE = { borderRadius: 22, borderCurve: "circular", overflow: "hidden" } as const;

function formatTime(seconds: number) {
  const value = Math.floor(seconds);
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

/**
 * Controls for the reply read aloud, above the composer of every thread while it is read, since
 * reading outlives its thread: pause, where it is with a timeline to move it, how fast, and stop,
 * with a way back to the word read once it is scrolled away, or to its thread from another.
 */
export function ReadAloudBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const id = state.id;
  if (
    id === null ||
    (state.status !== "loading" && state.status !== "playing" && state.status !== "paused")
  )
    return null;
  const here = id.startsWith(`${props.environmentId}:${props.threadId}:`);
  // Ids are `<environment>:<thread>:<message>`.
  const [environmentId, threadId] = id.split(":");
  return (
    <Animated.View
      className="shrink-0 px-3 pb-2"
      entering={FadeInDown.duration(180)}
      exiting={FadeOut.duration(120)}
    >
      <ReadAloudBarControls
        id={id}
        status={state.status}
        source={
          here || !environmentId || !threadId
            ? null
            : { environmentId: environmentId as EnvironmentId, threadId: threadId as ThreadId }
        }
      />
    </Animated.View>
  );
}

function ReadAloudBarControls(props: {
  readonly id: string;
  readonly status: "loading" | "playing" | "paused";
  readonly source: ScopedThreadRef | null;
}) {
  const { id, status, source } = props;
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const settings = useReadAloudSettings();
  const away = useSyncExternalStore(subscribeReadAloudAway, getReadAloudAway);
  const progress = useSyncExternalStore(
    readAloudController.subscribeProgress,
    readAloudController.getProgress,
  );
  const sourceShell = useThreadShell(source);
  const openThread = useOpenLinkedThread();
  // The dragged position while the user scrubs, so new words don't move the thumb back.
  const [scrub, setScrub] = useState<number | null>(null);

  const reportError = () => alertReadAloudError(id, gt`Could not read aloud`);
  const changeSpeed = (speed: number) => {
    if (speed === settings.speed) return;
    void savePreferences({ readAloud: { ...settings, speed } });
    void readAloudController.setSpeed(speed)?.then(reportError);
  };
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const speedLabel = gt`${{ speed: speedFormat.format(settings.speed) }}×`;
  // Times are estimated from what is left to speak, since a reply's audio is made as it is read.
  const timeline = progress?.id === id ? progress : null;
  const rate = READ_ALOUD_CHARACTERS_PER_SECOND * settings.speed;
  const length = Math.max(1, timeline?.length ?? 1);
  const position = scrub ?? timeline?.at ?? 0;
  const elapsed = formatTime(position / rate);
  const total = `~${formatTime(length / rate)}`;

  return (
    <ComposerSurface animateLayout={false} style={BAR_SHAPE}>
      <View accessibilityRole="toolbar" accessibilityLabel={gt`Read aloud`}>
        <View className="h-11 flex-row items-center">
          {status === "loading" ? (
            <View
              accessible
              accessibilityLabel={gt`Preparing speech`}
              accessibilityState={{ busy: true }}
              className="h-11 w-11 items-center justify-center"
            >
              <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
            </View>
          ) : (
            <BarButton
              label={status === "playing" ? gt`Pause reading` : gt`Resume reading`}
              icon={status === "playing" ? "pause.fill" : "play.fill"}
              onPress={() => {
                if (status === "playing") return readAloudController.pause();
                void readAloudController.resume().then(reportError);
              }}
            />
          )}
          <View className="min-w-0 flex-1 flex-row items-center gap-2">
            {away?.id === id ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Jump to current`}
                className="h-11 min-w-0 shrink flex-row items-center gap-1 active:opacity-70"
                onPress={scrollToReadAloud}
              >
                <SymbolView
                  name={away.side === "above" ? "arrow.up" : "arrow.down"}
                  size={12}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
                <Text
                  className="min-w-0 shrink font-t3-medium text-sm text-foreground"
                  numberOfLines={1}
                >
                  {gt`Jump to current`}
                </Text>
              </Pressable>
            ) : source ? (
              <Pressable
                accessibilityRole="link"
                className="h-11 min-w-0 shrink justify-center active:opacity-70"
                onPress={() => openThread(source)}
              >
                <Text className="min-w-0 font-t3-medium text-sm text-foreground" numberOfLines={1}>
                  {sourceShell?.title?.trim() || gt`Other thread`}
                </Text>
              </Pressable>
            ) : timeline === null ? (
              <Text
                className="min-w-0 shrink font-t3-medium text-sm text-foreground"
                numberOfLines={1}
              >
                {gt`Preparing to read`}
              </Text>
            ) : null}
            {timeline ? (
              <Text
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                className="ml-auto shrink-0 text-xs tabular-nums text-foreground-muted"
              >
                {`${elapsed} / ${total}`}
              </Text>
            ) : null}
          </View>
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`Playback speed: ${{ speed: speedFormat.format(settings.speed) }}×`}
            title={gt`Playback speed`}
            actions={READ_ALOUD_SPEEDS.map((speed) => ({
              id: String(speed),
              title: gt`${{ speed: speedFormat.format(speed) }}×`,
              state: speed === settings.speed ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={({ nativeEvent }) => changeSpeed(Number(nativeEvent.event))}
          >
            {/* As wide as the widest speed, so picking one never moves the time. */}
            <View className="h-11 w-17 flex-row items-center justify-end gap-1">
              <Text className="font-t3-medium text-sm tabular-nums text-foreground-secondary">
                {speedLabel}
              </Text>
              <SymbolView
                name="chevron.down"
                size={10}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </View>
          </Menu>
          <BarButton label={gt`Stop reading`} icon="stop.fill" onPress={readAloudController.stop} />
        </View>
        {timeline ? (
          <View className="px-3 pb-1">
            <ReadAloudTimeline
              position={position}
              length={length}
              skip={10 * rate}
              valueLabel={gt`${elapsed} of ${total}`}
              onScrub={setScrub}
              onSeek={(at) => void readAloudController.seekSpoken(at)?.then(reportError)}
            />
          </View>
        ) : null}
      </View>
    </ComposerSurface>
  );
}

function BarButton(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      className="h-11 w-11 items-center justify-center active:opacity-70"
      onPress={props.onPress}
    >
      <SymbolView
        name={props.icon}
        size={13}
        tintColorClassName="accent-foreground-secondary"
        type="monochrome"
      />
    </Pressable>
  );
}
