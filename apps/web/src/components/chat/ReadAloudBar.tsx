import { READ_ALOUD_SPEEDS, type ScopedThreadRef } from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  READ_ALOUD_CHARACTERS_PER_SECOND,
  type ReadAloudProgress,
} from "@t3tools/client-runtime/read-aloud";
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PauseIcon, PlayIcon, SquareIcon } from "lucide-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { shortcutLabelForCommand } from "~/keybindings";
import { useThreadShell } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { readAloudController } from "../../speech/readAloud";
import {
  readAloudAway,
  returnToReadAloud,
  subscribeReadAloudAway,
} from "../../speech/readAloudHighlight";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";

const SEEK_SECONDS = 10;

function formatTime(seconds: number) {
  const value = Math.floor(seconds);
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

/** Read-aloud ids are `<thread key>:<message id>`; null when the reply is from `threadRef`. */
function otherThread(id: string, threadRef: ScopedThreadRef | null) {
  const source = parseScopedThreadKey(id.slice(0, id.lastIndexOf(":")));
  return source &&
    (source.environmentId !== threadRef?.environmentId || source.threadId !== threadRef.threadId)
    ? source
    : null;
}

/**
 * Above the composer while a reply is read, in every thread since reading outlives its thread:
 * pause, where it is with a timeline to move it, how fast, and stop.
 */
export function ReadAloudBar({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const state = useSyncExternalStore(
    readAloudController.subscribe,
    readAloudController.getSnapshot,
  );
  const shown =
    state.id !== null &&
    (state.status === "loading" || state.status === "playing" || state.status === "paused");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds a document listener that pauses reading when a page video or audio starts.
  useEffect(() => {
    if (!shown) return;
    // Media events do not bubble, so only a capture listener hears every page video start.
    // The read-aloud audio is never in the document, so it does not pause itself.
    const pauseForMedia = () => readAloudController.pause();
    document.addEventListener("play", pauseForMedia, true);
    return () => document.removeEventListener("play", pauseForMedia, true);
  }, [shown]);
  if (!shown || state.id === null) return null;
  return (
    <ReadAloudBarControls
      id={state.id}
      paused={state.status === "paused"}
      source={otherThread(state.id, threadRef)}
    />
  );
}

function ReadAloudBarControls(props: {
  readonly id: string;
  readonly paused: boolean;
  readonly source: ScopedThreadRef | null;
}) {
  const { id, paused, source } = props;
  const gt = useGT();
  const speedFormat = new Intl.NumberFormat(useFormattingLocale());
  const settings = useClientSettings((value) => value.readAloud);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sourceShell = useThreadShell(source);
  const away = useSyncExternalStore(subscribeReadAloudAway, readAloudAway);
  const progress = useSyncExternalStore(
    readAloudController.subscribeProgress,
    readAloudController.getProgress,
  );
  const shortcut = (command: "readAloud.toggle" | "readAloud.stop") =>
    shortcutLabelForCommand(keybindings, command, {
      context: { terminalFocus: false, readAloudActive: true },
    });
  const toggle = paused ? gt`Resume reading` : gt`Pause reading`;

  return (
    <ComposerBanner.Attachment className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
      <ComposerBanner.Root role="toolbar" aria-label={gt`Read aloud`}>
        <ComposerBanner.Row>
          <ComposerBanner.Content className="gap-2">
            <BarButton
              label={toggle}
              shortcut={shortcut("readAloud.toggle")}
              onClick={() =>
                paused ? void readAloudController.resume() : readAloudController.pause()
              }
            >
              {paused ? (
                <PlayIcon className="fill-current" />
              ) : (
                <PauseIcon className="fill-current" />
              )}
            </BarButton>
            {source ? (
              <Link
                to="/$environmentId/$threadId"
                params={source}
                className="max-w-[35%] shrink-0 truncate font-medium hover:underline"
              >
                {sourceShell?.title?.trim() || gt`Other thread`}
              </Link>
            ) : null}
            {progress?.id === id ? (
              <ReadAloudTimeline progress={progress} speed={settings.speed} />
            ) : (
              <span
                role="status"
                className="min-w-0 truncate text-muted-foreground [text-box:trim-both_cap_alphabetic]"
              >
                {gt`Preparing to read…`}
              </span>
            )}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap">
            {away ? (
              <Badge
                variant="info"
                size="control"
                render={<button type="button" onClick={returnToReadAloud} />}
              >
                {away === "above" ? <ArrowUpIcon /> : <ArrowDownIcon />}
                {gt`Jump to current`}
              </Badge>
            ) : null}
            <Select
              value={String(settings.speed)}
              onValueChange={(value) => {
                const speed = Number(value);
                void updateClientSettings({ readAloud: { ...settings, speed } });
                void readAloudController.setSpeed(speed);
              }}
            >
              <SelectTrigger size="compact" variant="ghost" aria-label={gt`Read-aloud speed`}>
                <SelectValue>{speedFormat.format(settings.speed)}×</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {READ_ALOUD_SPEEDS.map((speed) => (
                  <SelectItem key={speed} value={String(speed)}>
                    {speedFormat.format(speed)}×
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <BarButton
              label={gt`Stop reading`}
              shortcut={shortcut("readAloud.stop")}
              onClick={() => readAloudController.stop()}
            >
              <SquareIcon className="fill-current" />
            </BarButton>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

/**
 * Times are estimated from what is left to speak, since a reply's audio is made as it is read.
 * Dragging moves the reading only when let go, as a jump past the audio made so far makes more.
 */
function ReadAloudTimeline({
  progress,
  speed,
}: {
  readonly progress: ReadAloudProgress;
  readonly speed: number;
}) {
  const gt = useGT();
  const [scrub, setScrub] = useState<number | null>(null);
  const rate = READ_ALOUD_CHARACTERS_PER_SECOND * speed;
  const at = scrub ?? progress.at;
  const length = Math.max(1, progress.length);
  const ratio = Math.min(1, at / length);
  const elapsed = formatTime(at / rate);
  const total = `~${formatTime(length / rate)}`;
  const commit = () => {
    if (scrub === null) return;
    setScrub(null);
    void readAloudController.seekSpoken(scrub);
  };
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground text-xs tabular-nums">
      <span>{elapsed}</span>
      <input
        type="range"
        aria-label={gt`Reading position`}
        aria-valuetext={gt`${elapsed} of ${total}`}
        className="settings-slider min-w-0 flex-1"
        min={0}
        max={length}
        step={1}
        value={at}
        style={
          {
            "--settings-slider-progress": `${ratio * 100}%`,
            "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
          } as CSSProperties
        }
        onChange={(event) => setScrub(Number(event.currentTarget.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
        onKeyDown={(event) => {
          // A character a step keeps dragging smooth, but would make arrow keys crawl.
          const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
          if (direction === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          void readAloudController.seekSpoken(
            Math.min(length - 1, Math.max(0, progress.at + direction * SEEK_SECONDS * rate)),
          );
        }}
      />
      <span>{total}</span>
    </span>
  );
}

function BarButton(props: {
  readonly label: string;
  readonly shortcut: string | null;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={props.label}
            onClick={props.onClick}
          >
            {props.children}
          </Button>
        }
      />
      <TooltipPopup>
        {props.label}
        {props.shortcut ? ` (${props.shortcut})` : ""}
      </TooltipPopup>
    </Tooltip>
  );
}
