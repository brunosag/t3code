import {
  type EnvironmentId,
  type UnifiedSettings,
  USAGE_ACCOUNT_IMAGE_MAX_LENGTH,
  type UsageLimitSourceAccount,
  type UsageLimitSourceAccountProfile,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { withHubLabel } from "@t3tools/client-runtime/usage-limit-controls";
import { T, useGT, Var } from "gt-react";
import { GaugeIcon, PlusIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AccountChip } from "../usage/AccountChip";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsEmptyState, SettingsRow, SettingsSection } from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";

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
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const entries = Object.entries(sources);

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

  const saveLabel = (id: string, source: UsageLimitSourceConfig, name: string) =>
    updateSettings({ usageLimitSources: { [id]: withHubLabel(source, name) } });

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <div className="flex gap-2">
              <Button size="xs" variant="secondary" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add hub</T>
              </Button>
              <Button size="xs" variant="secondary" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add HTTP source</T>
              </Button>
            </div>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <div className="py-8">
            <SettingsEmptyState
              icon={<GaugeIcon />}
              title={gt`No usage sources configured.`}
              description={gt`Add a CLIProxyAPI hub or HTTP quota source to show extra quota next to your providers.`}
            />
          </div>
        ) : (
          entries.map(([id, source]) => {
            const kindLabel = source.kind === "http" ? gt`HTTP quota source` : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            const accounts =
              serverConfig?.usageLimitSources?.find((snapshot) => snapshot.id === id)?.accounts ??
              [];
            return (
              <SettingsRow
                key={id}
                title={
                  readOnly ? (
                    <Tooltip>
                      <TooltipTrigger render={<span tabIndex={0} />}>{label}</TooltipTrigger>
                      <TooltipPopup>
                        <span className="block">{kindLabel}</span>
                        {label !== source.url ? <span className="block">{source.url}</span> : null}
                      </TooltipPopup>
                    </Tooltip>
                  ) : (
                    <span className="block w-56 max-w-full">
                      <UsageHubNameInput
                        key={source.label ?? ""}
                        name={source.label ?? ""}
                        url={source.url}
                        onSave={(name) => saveLabel(id, source, name)}
                      />
                    </span>
                  )
                }
                description={
                  source.enabled ? kindLabel : gt({ context: "provider status" })`Disabled`
                }
                control={
                  !readOnly ? (
                    <RemoveUsageProviderButton
                      label={label}
                      onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                    />
                  ) : null
                }
              >
                {accounts.length > 0 ? (
                  <div className="mt-3 flex flex-col border-t border-divider py-1">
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
              </SettingsRow>
            );
          })
        )}
      </SettingsSection>
      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function UsageHubNameInput({
  name,
  url,
  onSave,
}: {
  readonly name: string;
  readonly url: string;
  readonly onSave: (name: string) => void;
}) {
  const [draft, setDraft] = useState(name);
  return (
    <Input
      size="settings"
      value={draft}
      placeholder={url}
      aria-label="Hub name"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft.trim() !== name) onSave(draft);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The saved connection and its credentials are removed from this environment.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="secondary" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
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
  const chip = "size-7 text-meta";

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
      {readOnly ? (
        <AccountChip email={account.email ?? account.id} image={profile.image} className={chip} />
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="bare"
                size="icon-sm-pill"
                onClick={() => fileInput.current?.click()}
                aria-label={`Choose an image for ${identity}`}
              />
            }
          >
            <AccountChip
              email={account.email ?? account.id}
              image={profile.image}
              className={chip}
            />
          </TooltipTrigger>
          <TooltipPopup side="top">Choose image</TooltipPopup>
        </Tooltip>
      )}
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
          size="settings"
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
        <span className="flex min-w-0 items-baseline gap-2 text-meta">
          <span className="truncate text-muted-foreground">{identity}</span>
          {account.plan ? (
            <span className="shrink-0 text-dim-foreground">{account.plan}</span>
          ) : null}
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
