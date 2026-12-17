import { useGT } from "gt-react";
import { HistoryIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useRef,
} from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { textDirection } from "~/textDirection";
import { useSearchQueryHistoryStore } from "../../searchQueryHistoryStore";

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
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  /** Clears the query and puts the field away. */
  onClose: () => void;
}

/** The thread search field, shown while the search icon has it open or a query is in it. */
export function SidebarThreadSearchField({
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClose,
}: SidebarThreadSearchFieldProps) {
  const gt = useGT();
  const history = useSearchQueryHistoryStore();
  const historyMenuOpenRef = useRef(false);
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  return (
    <div className="flex h-8 min-w-0 items-center gap-2 rounded-md bg-sidebar-row-hover px-2 py-1.5 text-sm text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
      <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
      <SidebarInput
        ref={searchInputRef}
        nativeInput
        autoFocus
        type="search"
        dir={textDirection(searchQuery) ?? "auto"}
        value={searchQuery}
        onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isSearching) {
            event.preventDefault();
            onClose();
            return;
          }
          onSearchKeyDown(event);
        }}
        onBlur={() => {
          if (!isSearching && !historyMenuOpenRef.current) onClose();
        }}
        placeholder={gt({ context: "search field placeholder" })`Search`}
        aria-label={gt`Search threads`}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={resultsVisible}
        aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
        aria-activedescendant={
          activeResultExists ? `sidebar-thread-search-result-${activeSearchResultIndex}` : undefined
        }
        className="min-w-0 flex-1"
      />
      {history.queries.length > 0 ? (
        <Menu
          onOpenChange={(open) => {
            historyMenuOpenRef.current = open;
          }}
        >
          <MenuTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                className="shrink-0"
                aria-label={gt`Recent searches`}
                // Keeps focus in the field, so its blur doesn't close it before the menu opens.
                onMouseDown={(event) => event.preventDefault()}
              />
            }
          >
            <HistoryIcon className="size-3" />
          </MenuTrigger>
          <MenuPopup align="end" finalFocus={searchInputRef}>
            {history.queries.map((query) => (
              <MenuItem key={query} onClick={() => onSearchQueryChange(query)}>
                <MenuItemLabel dir={textDirection(query)}>{query}</MenuItemLabel>
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                onSearchQueryChange("");
                history.clear();
              }}
            >
              <MenuItemLabel>{gt`Clear search history`}</MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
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
