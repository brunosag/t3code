import { useGT } from "gt-react";
import { SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useStore } from "zustand";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import {
  activeSearchResultIndex,
  searchResultElementId,
  type SearchHighlight,
} from "./SidebarSearchResults";

export interface SidebarThreadHeaderActionsProps {
  hasProjects: boolean;
  projectScope: ReactNode;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchOpen: boolean;
  onOpenSearch: () => void;
}

/** The sidebar's icons in the window's top row, as Tutor keeps them: search, projects, new thread. */
export function SidebarThreadHeaderActions({
  hasProjects,
  projectScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchOpen,
  onOpenSearch,
}: SidebarThreadHeaderActionsProps) {
  const gt = useGT();
  const newThreadLabel = newThreadShortcutLabel
    ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
    : gt`New thread`;
  return (
    <div className="isolate flex shrink-0 items-center [-webkit-app-region:no-drag]">
      <SidebarHeaderIconButton
        label={gt`Search threads`}
        aria-pressed={searchOpen}
        onClick={onOpenSearch}
      >
        <SearchIcon className="size-5" />
      </SidebarHeaderIconButton>
      {hasProjects ? projectScope : null}
      <SidebarHeaderIconButton
        label={gt`New thread`}
        tooltip={
          showNewThreadInProjectHint ? (
            <span className="flex flex-col gap-0.5">
              <span>{newThreadLabel}</span>
              <span className="text-muted-foreground">
                {newThreadInProjectShortcutLabel
                  ? gt`New thread in current project: Shift+click (${{ shortcut: newThreadInProjectShortcutLabel }})`
                  : gt`New thread in current project: Shift+click`}
              </span>
            </span>
          ) : (
            newThreadLabel
          )
        }
        disabled={newThreadDisabled}
        onClick={onNewThread}
      >
        <SquarePenIcon className="size-5" />
      </SidebarHeaderIconButton>
    </div>
  );
}

export interface SidebarThreadSearchFieldProps {
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchFocus: () => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultKeys: ReadonlyArray<string>;
  searchHighlight: SearchHighlight;
  /** Clears the query and puts the field away. */
  onClose: () => void;
}

/** The thread search field, shown while the search icon has it open or a query is in it. */
export function SidebarThreadSearchField({
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchFocus,
  onSearchKeyDown,
  isSearching,
  searchResultKeys,
  searchHighlight,
  onClose,
}: SidebarThreadSearchFieldProps) {
  const gt = useGT();
  const activeIndex = useStore(searchHighlight, ({ key }) =>
    activeSearchResultIndex(searchResultKeys, key, !isSearching),
  );
  const resultsVisible = searchResultKeys.length > 0;
  return (
    <div className="flex h-8 min-w-0 items-center gap-2 rounded-md bg-sidebar-row-hover px-2 py-1.5 text-sm text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
      <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
      <SidebarInput
        ref={searchInputRef}
        nativeInput
        autoFocus
        // Native search inputs clear on Escape even during IME composition.
        type="text"
        enterKeyHint="search"
        dir={textDirection(searchQuery) ?? "auto"}
        value={searchQuery}
        onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
        onFocus={onSearchFocus}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isSearching) {
            event.preventDefault();
            onClose();
            return;
          }
          onSearchKeyDown(event);
        }}
        onBlur={() => {
          if (!isSearching) onClose();
        }}
        placeholder={gt({ context: "search field placeholder" })`Search`}
        aria-label={gt`Search threads`}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={resultsVisible}
        aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
        aria-activedescendant={
          resultsVisible && activeIndex >= 0 ? searchResultElementId(activeIndex) : undefined
        }
        className="min-w-0 flex-1"
      />
      <Button
        type="button"
        size="icon-micro"
        variant="ghost-muted"
        className="shrink-0"
        aria-label={gt`Close thread search`}
        // Keeps focus in the field, so its blur doesn't close it first.
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClose}
      >
        <XIcon className="size-3" />
      </Button>
    </div>
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "isActive" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-9 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
