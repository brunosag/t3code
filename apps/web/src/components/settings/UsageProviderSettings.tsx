import {
  type UsageSourceKind,
  usageSourceKindLabel,
  usageSourceName,
} from "@t3tools/client-runtime/usage-sources";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_ACCOUNT_IMAGE_MAX_LENGTH,
  type UsageLimitSourceAccount,
  type UsageLimitSourceAccountProfile,
} from "@t3tools/contracts/providerUsageLimits";
import type { UnifiedSettings, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { T, useGT, useMessages, Var } from "gt-react";
import { LinkIcon, NetworkIcon, PlusIcon, XIcon } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useServerConfigs } from "../../state/entities";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AccountChip } from "../usage/AccountChip";
import { UsageLimitSourceDialog, type UsageSourceTarget } from "./AddUsageLimitSourceDialog";
import {
  RemoveSettingsItemDialog,
  SettingsItemRow,
  useSaveEnvironmentSettings,
} from "./SettingsItemRow";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const KIND_ICONS = { cliproxy: NetworkIcon, http: LinkIcon };

/** Rows that list, add, edit, and remove the places one environment reads usage limits from. */
export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const readings = useServerConfigs().get(environmentId)?.usageLimitSources;
  const [editing, setEditing] = useState<UsageSourceTarget | null>(null);
  const [removing, setRemoving] = useState<{
    readonly id: UsageLimitSourceId;
    readonly name: string;
  } | null>(null);
  const kinds: ReadonlyArray<{ readonly kind: UsageSourceKind; readonly description: string }> = [
    { kind: "cliproxy", description: gt`Limits of every account a hub pools` },
    { kind: "http", description: gt`Limits your own endpoint reports as JSON` },
  ];

  const saveProfile = (
    id: string,
    source: UsageLimitSourceConfig,
    accountId: string,
    profile: UsageLimitSourceAccountProfile,
  ) => {
    const accounts = Object.fromEntries(
      Object.entries(source.accounts ?? {}).filter(([candidate]) => candidate !== accountId),
    );
    if (profile.name || profile.image) accounts[accountId] = profile;
    // The redacted management key round-trips as a marker, so the stored key is kept.
    updateSettings({ usageLimitSources: { [id]: { ...source, accounts } } });
  };

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        description={gt`Other places to read subscription limits from. They show in Usage → Limits.`}
        headerAction={
          !readOnly ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" />}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add source</T>
              </MenuTrigger>
              <MenuPopup align="end">
                {kinds.map(({ kind, description }) => {
                  const Icon = KIND_ICONS[kind];
                  return (
                    <MenuItem key={kind} onClick={() => setEditing({ kind, saved: null })}>
                      <Icon aria-hidden />
                      <span className="grid py-0.5">
                        <span>{usageSourceKindLabel(kind, m)}</span>
                        <span className="text-xs text-muted-foreground">{description}</span>
                      </span>
                    </MenuItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          ) : null
        }
      >
        {Object.keys(sources).length === 0 ? (
          <SettingsRow title={gt`No usage sources yet`} />
        ) : null}
        {Object.entries(sources).map(([key, source]) => {
          const id = UsageLimitSourceId.make(key);
          const name = usageSourceName(source);
          const Icon = KIND_ICONS[source.kind];
          const accounts = readings?.find((reading) => reading.id === id)?.accounts ?? [];
          return (
            <Fragment key={id}>
              <SettingsItemRow
                environmentId={environmentId}
                settingPath={`usageLimitSources.${id}`}
                icon={<Icon aria-hidden />}
                name={name}
                detail={
                  <>
                    {usageSourceKindLabel(source.kind, m)} · <bdi dir="ltr">{source.url}</bdi>
                  </>
                }
                problem={
                  source.enabled ? readings?.find((reading) => reading.id === id)?.error : undefined
                }
                enabled={source.enabled}
                readOnly={readOnly}
                onEnabledChange={(enabled) =>
                  updateSettings({ usageLimitSources: { [id]: { ...source, enabled } } })
                }
                onEdit={() => setEditing({ kind: source.kind, saved: { id, source } })}
                onRemove={() => setRemoving({ id, name })}
              />
              {accounts.length > 0 ? (
                <div className="flex flex-col py-1 pr-3 pl-11 sm:pr-4">
                  {accounts.map((account) => {
                    const profile = source.accounts?.[account.id] ?? {};
                    return (
                      <UsageAccountProfileEditor
                        key={`${account.id}:${profile.name ?? ""}`}
                        account={account}
                        profile={profile}
                        readOnly={readOnly}
                        onSave={(next) => saveProfile(id, source, account.id, next)}
                      />
                    );
                  })}
                </div>
              ) : null}
            </Fragment>
          );
        })}
      </SettingsSection>
      {editing !== null && !readOnly ? (
        <UsageLimitSourceDialog
          target={editing}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
          // A save that finishes after another dialog opened leaves that one open.
          onClose={() => setEditing((current) => (current === editing ? null : current))}
        />
      ) : null}
      {removing !== null && !readOnly ? (
        <RemoveSettingsItemDialog
          name={removing.name}
          description={
            <T>
              Its limits no longer show in Usage. Any key stored on <Var>{environmentLabel}</Var> is
              deleted.
            </T>
          }
          onRemove={() => saveSettings({ usageLimitSources: { [removing.id]: null } })}
          onClose={() => setRemoving((current) => (current === removing ? null : current))}
        />
      ) : null}
    </>
  );
}

const AVATAR_PIXELS = 96;

async function avatarDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_PIXELS;
  canvas.height = AVATAR_PIXELS;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable.");
  context.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    AVATAR_PIXELS,
    AVATAR_PIXELS,
  );
  bitmap.close();
  // Safari encodes unsupported WebP requests as PNG, which is several times larger.
  const webp = canvas.toDataURL("image/webp", 0.85);
  return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/jpeg", 0.85);
}

function UsageAccountProfileEditor({
  account,
  profile,
  readOnly,
  onSave,
}: {
  readonly account: UsageLimitSourceAccount;
  readonly profile: UsageLimitSourceAccountProfile;
  readonly readOnly: boolean;
  readonly onSave: (profile: UsageLimitSourceAccountProfile) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(profile.name ?? "");
  const identity = account.email ?? account.id;

  const save = (next: { readonly name?: string; readonly image?: string | undefined }) => {
    const nextName = (next.name ?? name).trim();
    const image = "image" in next ? next.image : profile.image;
    onSave({ ...(nextName ? { name: nextName } : {}), ...(image ? { image } : {}) });
  };

  const chooseImage = async (file: File) => {
    const image = await avatarDataUrl(file).catch(() => null);
    if (!image || image.length > USAGE_ACCOUNT_IMAGE_MAX_LENGTH) {
      toastManager.add({
        type: "error",
        title: "Image not used",
        description: "Choose a PNG, JPEG, or WebP image.",
      });
      return;
    }
    save({ image });
  };

  return (
    <div className="flex items-center gap-3 py-1.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={readOnly}
              onClick={() => fileInput.current?.click()}
              aria-label={`Choose an image for ${identity}`}
              className="shrink-0 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
            />
          }
        >
          <AccountChip
            email={account.email ?? account.id}
            image={profile.image}
            className="size-8 text-xs"
          />
        </TooltipTrigger>
        <TooltipPopup side="top">Choose image</TooltipPopup>
      </Tooltip>
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void chooseImage(file);
        }}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Input
          size="sm"
          value={name}
          placeholder="Name"
          aria-label={`Name for ${identity}`}
          disabled={readOnly}
          onChange={(event) => setName(event.target.value)}
          onBlur={() => {
            if (name.trim() !== (profile.name ?? "")) save({ name });
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <span className="truncate text-xs text-muted-foreground">
          {identity}
          {account.plan ? ` · ${account.plan}` : ""}
        </span>
      </div>
      {profile.image && !readOnly ? (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={`Remove the image for ${identity}`}
          onClick={() => save({ image: undefined })}
        >
          <XIcon aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}
