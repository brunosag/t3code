import { useSyncExternalStore, type CSSProperties, type ReactElement } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  PauseIcon,
  PlayIcon,
  SquareIcon,
  TriangleAlertIcon,
  Volume2Icon,
  XIcon,
} from "lucide-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { READ_ALOUD_SPEEDS } from "@t3tools/client-runtime/read-aloud-controller";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";

import { getClientSettings } from "~/hooks/useSettings";
import { shortcutLabelForCommand } from "~/keybindings";
import { READ_ALOUD_SEEK_SECONDS, readAloud } from "~/lib/readAloud";
import { useThreadShell } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerBanner } from "./ComposerBanner";

const getServerSnapshot = () => null;

function messageKey(threadKey: string, messageId: string) {
  return `${threadKey}\0${messageId}`;
}

/** Reads a reply aloud; false when it has no text or its thread is not on a server. */
export function startReadAloud(threadKey: string, messageId: string, text: string): boolean {
  const environmentId = parseScopedThreadKey(threadKey)?.environmentId;
  if (environmentId === undefined || !text.trim()) return false;
  // Loaded on demand so the remark parser stays out of the main web bundle.
  void import("@t3tools/client-runtime/read-aloud").then(({ speechInputFromMarkdown }) =>
    readAloud.start(messageKey(threadKey, messageId), {
      environmentId,
      ...speechInputFromMarkdown(text),
      voice: getClientSettings().readAloudVoice,
      model: getClientSettings().readAloudModel,
    }),
  );
  return true;
}

function shortcutLabel(keybindings: ResolvedKeybindingsConfig, command: KeybindingCommand) {
  return shortcutLabelForCommand(keybindings, command, {
    context: { terminalFocus: false, readAloudActive: true },
  });
}

function ShortcutTooltip(props: {
  label: string;
  shortcut: string | null;
  children: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={props.children} />
      <TooltipPopup side="top">
        {props.label}
        {props.shortcut ? ` (${props.shortcut})` : ""}
      </TooltipPopup>
    </Tooltip>
  );
}

function formatTime(seconds: number) {
  const value = Math.floor(seconds);
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

function SkipBack10Icon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <g transform="translate(3.3333 1.7379) scale(0.7879)">
        <path
          fill="currentColor"
          d="M11.861,15.099L11.861,13.562C11.864,12.897 11.955,12.434 12.135,12.181C12.304,11.944 12.535,11.827 12.842,11.827C13.159,11.827 13.395,11.946 13.564,12.187C13.743,12.445 13.834,12.92 13.834,13.6L13.834,15.137C13.83,15.805 13.739,16.28 13.561,16.545C13.396,16.794 13.164,16.915 12.852,16.915C12.54,16.915 12.305,16.791 12.135,16.537C11.953,16.267 11.861,15.784 11.861,15.099M14.644,11.29C14.189,10.807 13.584,10.562 12.842,10.562C12.104,10.562 11.499,10.809 11.044,11.296C10.585,11.786 10.363,12.599 10.363,13.78L10.363,15.032C10.375,16.151 10.611,16.964 11.065,17.447C11.523,17.934 12.123,18.18 12.852,18.18C13.599,18.18 14.205,17.926 14.655,17.425C15.101,16.929 15.328,16.089 15.328,14.927L15.328,13.751C15.325,12.599 15.094,11.771 14.644,11.29M5.986,11.699L5.986,13.026L7.73,12.432L7.73,18.081L9.229,18.081L9.229,10.635L8.892,10.635L5.986,11.699Z"
        />
        <path
          stroke="currentColor"
          strokeWidth={1.875}
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M8.891,4.655C9.571,4.51 10.276,4.433 11,4.433C16.522,4.433 21,8.91 21,14.433C21,19.955 16.522,24.433 11,24.433C5.477,24.433 1,19.955 1,14.433M11.312,7.385L8.946,4.823C8.781,4.644 8.781,4.366 8.946,4.186L11.312,1.625"
        />
      </g>
    </svg>
  );
}

function SkipForward10Icon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <g transform="translate(3.3333 1.7379) scale(0.7879)">
        <path
          fill="currentColor"
          d="M11.861,15.099L11.861,13.562C11.864,12.897 11.955,12.434 12.135,12.181C12.304,11.944 12.535,11.827 12.842,11.827C13.159,11.827 13.395,11.946 13.564,12.187C13.743,12.445 13.834,12.92 13.834,13.6L13.834,15.137C13.83,15.805 13.739,16.28 13.561,16.545C13.396,16.794 13.164,16.915 12.852,16.915C12.54,16.915 12.305,16.791 12.135,16.537C11.953,16.267 11.861,15.784 11.861,15.099M14.644,11.29C14.189,10.807 13.584,10.562 12.842,10.562C12.104,10.562 11.499,10.809 11.044,11.296C10.585,11.786 10.363,12.599 10.363,13.78L10.363,15.032C10.375,16.151 10.611,16.964 11.065,17.447C11.523,17.934 12.123,18.18 12.852,18.18C13.599,18.18 14.205,17.926 14.655,17.425C15.101,16.929 15.328,16.089 15.328,14.927L15.328,13.751C15.325,12.599 15.094,11.771 14.644,11.29M5.986,11.699L5.986,13.026L7.73,12.432L7.73,18.081L9.229,18.081L9.229,10.635L8.892,10.635L5.986,11.699Z"
        />
        <path
          stroke="currentColor"
          strokeWidth={1.875}
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M13.109,4.657C12.429,4.51 11.725,4.433 11,4.433C5.479,4.433 1,8.91 1,14.433C1,19.957 5.479,24.433 11,24.433C16.524,24.433 21,19.957 21,14.433M10.688,7.386L13.056,4.824C13.221,4.644 13.221,4.368 13.056,4.188L10.688,1.625"
        />
      </g>
    </svg>
  );
}

export function ReadAloudButton({
  threadKey,
  messageId,
  text,
}: {
  threadKey: string;
  messageId: string;
  text: string;
}) {
  const key = messageKey(threadKey, messageId);
  const environmentId = parseScopedThreadKey(threadKey)?.environmentId;
  const state = useSyncExternalStore(
    readAloud.subscribe,
    () => readAloud.getSnapshot(key),
    getServerSnapshot,
  );
  if (environmentId === undefined || !text.trim()) return null;
  const active = state !== null && state.status !== "error";
  const label = active ? "Stop reading aloud" : "Read aloud";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            aria-label={label}
            onClick={() => {
              if (active) readAloud.stopMessage(key);
              else startReadAloud(threadKey, messageId, text);
            }}
          />
        }
      >
        {active ? (
          <SquareIcon className="size-3 fill-current" />
        ) : (
          <Volume2Icon className="size-3" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Sits above the composer so playback stays controllable after its message scrolls away.
 * Playback outlives the thread it came from, so every thread shows it with a link back.
 */
export function ReadAloudPlayer({ threadKey }: { threadKey: string }) {
  const state = useSyncExternalStore(
    readAloud.subscribe,
    () => readAloud.getSnapshot(),
    getServerSnapshot,
  );
  const sourceThreadKey = state?.messageKey.slice(0, state.messageKey.indexOf("\0")) ?? null;
  const sourceRef =
    sourceThreadKey !== null && sourceThreadKey !== threadKey
      ? parseScopedThreadKey(sourceThreadKey)
      : null;
  const sourceShell = useThreadShell(sourceRef);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  if (!state) return null;
  const preparing = state.status === "preparing";
  // Buffering still means the user asked to listen, so it offers Pause.
  const playing = state.status === "playing" || state.status === "buffering";
  const playable = !preparing && state.status !== "error";
  // While generating, the bar spans the estimated response, so new sentences don't rescale it.
  const estimate = state.progress?.estimatedDuration ?? null;
  const length = Math.max(state.duration, estimate ?? 0);
  const total = !state.progress
    ? formatTime(length)
    : estimate === null
      ? "–:––"
      : `~${formatTime(length)}`;
  const ratio = length > 0 ? Math.min(1, state.position / length) : 0;
  const generated = length > 0 ? Math.min(1, state.duration / length) : 0;
  const seekStyle = {
    "--read-aloud-progress": `${ratio * 100}%`,
    "--read-aloud-fill-offset": `${0.3125 - ratio * 0.625}rem`,
    "--read-aloud-buffered-position": `calc(${generated * 100}% + ${0.3125 - generated * 0.625}rem)`,
  } as CSSProperties;

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        role="region"
        aria-label="Read aloud"
        density="comfortable"
        className="[&>[data-composer-banner-row]:first-child>[data-slot=read-aloud-stop]>[data-slot=button]]:rounded-ss-(--composer-banner-corner-top)"
      >
        <ComposerBanner.Row className="flex items-center gap-2">
          <span data-slot="read-aloud-stop" className="flex shrink-0 items-center">
            <ShortcutTooltip
              label="Stop reading"
              shortcut={shortcutLabel(keybindings, "readAloud.stop")}
            >
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                aria-label="Stop reading"
                onClick={() => readAloud.stop()}
              >
                <XIcon />
              </Button>
            </ShortcutTooltip>
          </span>
          <ComposerBanner.Content className="flex-1 gap-2.5 ps-0 text-muted-foreground tabular-nums sm:ps-0">
            {sourceRef ? (
              <Link
                to="/$environmentId/$threadId"
                params={sourceRef}
                className="max-w-[32%] shrink-0 truncate text-foreground hover:underline"
              >
                {sourceShell?.title?.trim() || "Other thread"}
              </Link>
            ) : null}
            {state.error ? (
              <span role="status" className="truncate">
                {state.error}
              </span>
            ) : preparing ? (
              <span role="status" className="truncate">
                {state.progress?.label ?? "Preparing speech…"}
                {state.progress?.percent != null ? ` ${state.progress.percent}%` : ""}
              </span>
            ) : (
              <>
                <input
                  type="range"
                  aria-label="Seek within response"
                  aria-valuetext={`${formatTime(state.position)} of ${total}`}
                  className="read-aloud-slider min-w-0 flex-1"
                  min={0}
                  max={length || 1}
                  step={0.1}
                  value={state.position}
                  disabled={state.duration === 0}
                  style={seekStyle}
                  onChange={(event) => readAloud.seek(Number(event.currentTarget.value))}
                  onKeyDown={(event) => {
                    // The fine step keeps dragging smooth, but would make arrow keys move 0.1s.
                    const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[
                      event.key
                    ];
                    if (direction === undefined || event.altKey || event.ctrlKey || event.metaKey)
                      return;
                    event.preventDefault();
                    readAloud.seekBy(direction * READ_ALOUD_SEEK_SECONDS);
                  }}
                />
                <Tooltip>
                  <TooltipTrigger render={<span className="shrink-0" />}>
                    {formatTime(state.position)}
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    <span className="tabular-nums">
                      {formatTime(state.position)} / {total}
                    </span>
                  </TooltipPopup>
                </Tooltip>
              </>
            )}
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="shrink-0 flex-nowrap gap-0.5">
            {state.notice && !state.error ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      role="img"
                      aria-label={state.notice}
                      className="inline-flex size-6 items-center justify-center text-warning-foreground"
                    />
                  }
                >
                  <TriangleAlertIcon className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup side="top" className="max-w-72">
                  {state.notice}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <Select
              value={state.speed}
              onValueChange={(value) => {
                if (value !== null) readAloud.setSpeed(value);
              }}
            >
              <SelectTrigger size="xs" variant="ghost" aria-label="Reading speed">
                <SelectValue>{state.speed}×</SelectValue>
              </SelectTrigger>
              <SelectPopup side="top">
                {READ_ALOUD_SPEEDS.map((speed) => (
                  <SelectItem key={speed} value={speed}>
                    {speed}×
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <ShortcutTooltip
              label={`Back ${READ_ALOUD_SEEK_SECONDS} seconds`}
              shortcut={shortcutLabel(keybindings, "readAloud.seekBackward")}
            >
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`Back ${READ_ALOUD_SEEK_SECONDS} seconds`}
                disabled={!playable || state.duration === 0}
                onClick={() => readAloud.seekBy(-READ_ALOUD_SEEK_SECONDS)}
              >
                <SkipBack10Icon className="size-4.5 text-foreground" />
              </Button>
            </ShortcutTooltip>
            <ShortcutTooltip
              label={playing ? "Pause reading" : "Play reading"}
              shortcut={shortcutLabel(keybindings, "readAloud.toggle")}
            >
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={playing ? "Pause reading" : "Play reading"}
                disabled={!playable}
                onClick={() => {
                  if (playing) readAloud.pause();
                  else void readAloud.resume();
                }}
              >
                {playing ? (
                  <PauseIcon className="size-3.5 fill-current text-foreground" />
                ) : (
                  <PlayIcon className="size-3.5 fill-current text-foreground" />
                )}
              </Button>
            </ShortcutTooltip>
            <ShortcutTooltip
              label={`Forward ${READ_ALOUD_SEEK_SECONDS} seconds`}
              shortcut={shortcutLabel(keybindings, "readAloud.seekForward")}
            >
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`Forward ${READ_ALOUD_SEEK_SECONDS} seconds`}
                disabled={!playable || state.duration === 0}
                onClick={() => readAloud.seekBy(READ_ALOUD_SEEK_SECONDS)}
              >
                <SkipForward10Icon className="size-4.5 text-foreground" />
              </Button>
            </ShortcutTooltip>
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
