import { ArrowLeftIcon, ChartNoAxesColumnIcon, SettingsIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { memo, type ReactNode } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";

import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { formatShortcutLabel } from "../../keybindings";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { cn } from "../../lib/utils";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { useWindowZoomFactor } from "~/browser/useBrowserLayoutZoomFactor";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  actions,
}: {
  isElectron: boolean;
  /** Sits at the row's right end, level with the window's sidebar toggle. */
  actions?: ReactNode;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        "@container/sidebar-header relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3 wco:max-md:pr-(--workspace-native-controls-inset)",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      {/* Offset like the toggle above, so the zoom pill and icons share its center line. */}
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 flex h-8 min-w-0 flex-1 items-center gap-x-2">
        {/* A narrow sidebar has no room for it beside the icons; Ctrl+0 still resets zoom. */}
        {isElectron ? (
          <div className="ml-[var(--workspace-titlebar-content-left)] hidden shrink-0 items-center md:@min-[15rem]/sidebar-header:flex">
            <WindowZoomIndicator onBackdrop={backdropVariant !== null} />
          </div>
        ) : null}
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
        {actions ? <div className="ms-auto flex shrink-0 items-center">{actions}</div> : null}
      </div>
    </div>
  );
});

const RESET_ZOOM_SHORTCUT = {
  key: "0",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
} as const;

function WindowZoomIndicator({ onBackdrop }: { onBackdrop: boolean }) {
  const percent = Math.round(useWindowZoomFactor() * 100);
  if (percent === 100) return null;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={`Zoom ${percent}%, reset to 100%`}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          onClick={() => void window.desktopBridge?.resetWindowZoom()}
          size="micro"
          variant={onBackdrop ? "media-navigation" : "muted-filled"}
        />
      }
      label={`Reset zoom (${formatShortcutLabel(RESET_ZOOM_SHORTCUT)})`}
      side="bottom"
    >
      <span className="tabular-nums">{percent}%</span>
    </SharedTooltipTrigger>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    // Shrinks only when the footer row runs out of room.
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            onClick={onClick}
            size="icon"
            className="size-[var(--workspace-titlebar-control-size)]"
          >
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const gt = useGT();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const [hiddenEntries] = useHiddenNavigationEntries();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };

  return (
    // With the footer's inset, as far from the corner as the window's top-left toggle, so
    // the corner icons share its column. Keep room for undo and updates at the minimum width.
    <SidebarMenu className="mx-1 mb-1 flex-row items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton
            onClick={() => {
              closeMobileSidebar();
              void navigateToMainApp();
            }}
          >
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={
              <>
                <SettingsIcon className="size-5" />
                {hasMcpFailures ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Settings`}
            onClick={() => {
              closeMobileSidebar();
              void navigate({ to: "/settings" });
            }}
          />
          {!hiddenEntries.includes("usage") ? (
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon className="size-5" />}
              label={gt`Usage`}
              onClick={() => {
                closeMobileSidebar();
                void navigate({ to: "/usage" });
              }}
            />
          ) : null}
        </>
      )}
      <SidebarThreadUndoNotice />
      <SidebarHostPressureWarning />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});
