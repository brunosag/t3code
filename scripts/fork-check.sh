#!/usr/bin/env bash
# The fork's deploy gate (.github/workflows/deploy-fork-vps.yml), whose jobs run its two halves side
# by side: `tests`, and `lint` (format, lint and types). GitHub runs it: push to check/NAME (FORK.md).
# Each retained change in FORK.md keeps a test here, so an upstream merge that breaks one fails.
set -euo pipefail
cd "$(dirname "$0")/.."

# Upstream type-checks in its lint pass (no per-package typecheck tasks): format, lint and types.
case "${1:-}" in
  tests) ;;
  lint) exec vp run check ;;
  *) echo "usage: scripts/fork-check.sh tests|lint" >&2; exit 2 ;;
esac

# The deploy patches these npm-installed packages; a version bump must move their patches too.
for package in @ff-labs/fff-node @cursor/sdk; do
  patch_file="patches/${package//\//__}@$(node -p "require('./apps/server/package.json').dependencies['$package']").patch"
  test -f "$patch_file" && grep -qF "\"$patch_file\"" .github/workflows/deploy-fork-vps.yml || {
    echo "fork-check: deploy-fork-vps.yml must apply $patch_file to the host's $package" >&2
    exit 1
  }
done

# Upstream deletes scripts the fork's own workflows run (resolve-nightly-release.ts, Dec 2026).
for script in $(grep -ohE '(\.github/)?scripts/[A-Za-z0-9_./-]+\.(ts|cjs|mjs|sh)' .github/workflows/*.yml | sort -u); do
  test -e "$script" || {
    echo "fork-check: a fork workflow runs $script, which no longer exists" >&2
    exit 1
  }
done

# The Linux desktop app, packaged or from source, wears T3 One's icon.
grep -qF '"assets/prod/t3-one-universal-1024.png"' scripts/build-desktop-artifact.ts &&
  grep -qF '"t3-one-universal-1024.png"' apps/desktop/src/app/DesktopAssets.ts || {
  echo "fork-check: the Linux desktop icon must stay T3 One's (assets/prod/t3-one-universal-1024.png)" >&2
  exit 1
}

# A collapsed sidebar peeks from the window's left edge; sidebar.browser.test.tsx covers the behavior.
grep -qF 'data-slot="sidebar-peek-edge"' apps/web/src/components/ui/sidebar.tsx || {
  echo "fork-check: the collapsed sidebar must keep its left-edge peek (apps/web/src/components/ui/sidebar.tsx)" >&2
  exit 1
}

# Inline audio pills seek in place; MessagesTimeline.browser.test.tsx covers the behavior.
[ "$(grep -cF '<AudioSeek' apps/web/src/components/files/AudioPreview.tsx)" = 2 ] || {
  echo "fork-check: inline audio pills must keep seeking in place (AudioPreview.tsx)" >&2
  exit 1
}

# Their right-click menu saves the recording; MediaActions.test.tsx covers the menu.
grep -qF 'kind: "audio",' apps/web/src/components/files/InlineAudioPreview.tsx || {
  echo "fork-check: inline audio pills must keep their Save audio menu (InlineAudioPreview.tsx)" >&2
  exit 1
}

# Videos the browser can't decode play as the server's H.264 copy; MediaVideoPlayer.browser.test.tsx covers it.
grep -qF 'src={shownSrc ?? src}' apps/web/src/components/media/MediaVideoPlayer.tsx || {
  echo "fork-check: undecodable videos must play their H.264 copy (MediaVideoPlayer.tsx)" >&2
  exit 1
}

# Side chats keep a model of their own; ChatView.browser.test.tsx covers the behavior.
grep -qF 'sideChatSelection: composesSideChat ? sideChatModel.selection : null' apps/web/src/components/chat/ChatComposer.tsx &&
  grep -qF 'modelSelection: sendCtx.selectedModelSelection' apps/web/src/components/chat/useComposerSend.ts || {
  echo "fork-check: /side must keep the side chats' own model (ChatComposer.tsx, useComposerSend.ts)" >&2
  exit 1
}

# Links in the composer look like links in messages.
grep -qF '    ComposerLinkExtension,' apps/web/src/components/ComposerPromptEditorTiptap.tsx || {
  echo "fork-check: the composer must keep drawing links as messages do (composerLinkDecorations.ts)" >&2
  exit 1
}

# Tutor's motion tokens and curves drive every transition (tutorMotion.test.ts covers their use).
for token in "--motion-quick: 120ms" "--motion-normal: 200ms" "--motion-slow: 280ms" \
  "--motion-arrive: cubic-bezier(0.16, 1, 0.3, 1)" "--motion-leave: cubic-bezier(0.4, 0, 1, 1)" \
  "--ease-out: var(--motion-arrive)" "--default-transition-duration: var(--motion-quick)" \
  "@utility motion-popup {" "@utility motion-reveal {" "@utility motion-surface {" "@utility floating-glass {"; do
  grep -qF -- "$token" apps/web/src/index.css || {
    echo "fork-check: apps/web/src/index.css lost Tutor's motion or floating glass ($token)" >&2
    exit 1
  }
done

# Tutor's look is the app's own: its palette paints the default appearance and its rules end index.css.
grep -qF "decodeThemeColors(TUTOR_THEME_COLORS.light)" packages/shared/src/themeColors.ts &&
  grep -qF "root.dataset.themeId = STANDARD_THEME_ID" apps/web/src/themePalette.ts &&
  grep -qF 'border-radius: 1.75rem !important' apps/web/src/index.css || {
  echo "fork-check: the default appearance must stay Tutor's built-in look (themeColors.ts, themePalette.ts, index.css)" >&2
  exit 1
}

# The deploy sets FORK_CHECK_SINCE to the last commit these checks passed on, and the tests
# cover only what changed since. Vitest reruns everything for package.json and Vite configs;
# the lockfile, patches and this script, which its module graph misses, rerun everything here.
test_scope=()
if [ -n "${FORK_CHECK_SINCE:-}" ] &&
  git diff --quiet "$FORK_CHECK_SINCE" HEAD -- pnpm-lock.yaml pnpm-workspace.yaml patches scripts/fork-check.sh; then
  test_scope=(--changed "$FORK_CHECK_SINCE" --passWithNoTests)
fi

vp test run "${test_scope[@]}" \
  apps/server/src/provider/ProviderRegistry.test.ts \
  apps/server/src/project/ProjectCloneTracker.test.ts \
  apps/server/src/sourceControl/SourceControlRepositoryService.test.ts \
  apps/server/src/textGeneration/CodexTextGeneration.test.ts \
  packages/shared/src/model.test.ts \
  apps/server/src/orchestration-v2/ProviderSessionManager.test.ts \
  apps/server/src/scheduledTasks/Schedule.test.ts \
  apps/server/src/scheduledTasks/ScheduledTaskService.test.ts \
  apps/server/src/mcp/OrchestratorMcpService.test.ts \
  apps/server/src/mcp/AgentFeatures.test.ts \
  packages/provider-core/src/server/agentFeatureInstructions.test.ts \
  packages/provider-core/src/server/orchestrationInstructions.test.ts \
  packages/provider-core/src/server/runtimeInstructions.test.ts \
  packages/client-runtime/src/agentFeatureSettings.test.ts \
  apps/server/src/background/SleepInhibitor.test.ts \
  apps/server/src/background/SleepInhibitor.integration.test.ts \
  apps/server/src/background/IdleRestart.test.ts \
  apps/server/src/cli/service.test.ts \
  packages/shared/src/orchestrationV2PendingBackgroundWork.test.ts \
  apps/server/src/webManifest.test.ts \
  packages/provider-core/src/server/maintenanceResolver.test.ts \
  apps/server/src/provider/providerMaintenanceRunner.test.ts \
  apps/web/src/providerInstances.test.ts \
  apps/web/src/components/settings/ProviderSettingsForm.test.ts \
  apps/web/src/components/settings/scheduledTasksSettings.logic.test.ts \
  packages/contracts/src/server.test.ts \
  packages/shared/src/serverSettings.test.ts \
  packages/shared/src/agentAwareness.test.ts \
  packages/shared/src/assistantCitations.test.ts \
  apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts \
  apps/server/src/provider/claudeDefaultWindows.test.ts \
  apps/server/src/usage/cliproxyApi.test.ts \
  apps/server/src/speech/CloudSpeech.test.ts \
  apps/server/src/provider/antigravityUsageLimits.test.ts \
  apps/server/src/provider/AntigravityProvider.test.ts \
  apps/server/src/provider/acp/AntigravityAcpSupport.test.ts \
  apps/server/src/provider/claudeReplyLimits.test.ts \
  apps/server/src/provider/claudeResetCredits.test.ts \
  apps/server/src/usage/UsageLimitHistory.test.ts \
  apps/server/src/usage/ColabUsageService.test.ts \
  apps/server/src/mobilePush/MobilePush.test.ts \
  apps/server/src/orchestration-v2/ProjectionSettlement.test.ts \
  apps/server/src/assets/AssetAccess.test.ts \
  apps/server/src/orchestration-v2/WireProjection.test.ts \
  apps/server/src/relay/AgentAwarenessRelay.test.ts \
  apps/server/src/usage/UsageLimitSources.test.ts \
  apps/server/src/usage/usageItems.test.ts \
  apps/web/src/components/usage/usageSources.test.ts \
  packages/shared/src/usageLimitRunway.test.ts \
  packages/shared/src/usageLimits.test.ts \
  packages/shared/src/colabUsage.test.ts \
  packages/shared/src/usagePage.test.ts \
  apps/server/src/usage/ElevenLabsCredits.test.ts \
  apps/web/src/components/usage/googleCloudCredits.test.ts \
  apps/web/src/components/GitActionsControl.logic.test.ts \
  apps/web/src/pendingUserInput.test.ts \
  apps/server/src/sharedDrafts.test.ts \
  apps/web/src/draftSync.test.ts \
  apps/web/src/components/Sidebar.logic.test.ts \
  packages/client-runtime/src/state/projectGrouping.test.ts \
  apps/web/src/components/tutorStyle.test.ts \
  apps/web/src/rightPanelStore.test.ts \
  apps/web/src/components/ui/tutorMotion.test.ts \
  apps/web/src/components/threadSidebarWidth.test.ts \
  apps/web/src/components/chat/MessagesTimeline.logic.test.ts \
  apps/web/src/components/media/MediaActions.test.tsx \
  packages/client-runtime/src/readAloudController.test.ts \
  packages/client-runtime/src/readAloud.test.ts \
  apps/web/src/keybindings.test.ts \
  apps/server/src/speech/speechText.test.ts \
  apps/server/src/speech/SpeechSynthesis.test.ts \
  apps/server/src/speech/VoiceService.test.ts \
  apps/server/src/speech/SpeechCache.test.ts \
  scripts/lib/cli-external-packages.test.ts \
  packages/client-runtime/src/modelSearch.test.ts \
  packages/client-runtime/src/state/sharedProviderSettings.test.ts \
  packages/client-runtime/src/voice-input/controller.test.ts \
  apps/web/src/versionSkew.test.ts \
  apps/web/src/components/settings/AddUsageLimitSourceDialog.logic.test.ts \
  apps/web/src/components/usage/usagePagePreferences.test.ts \
  packages/client-runtime/src/usageLimitControls.test.ts \
  packages/contracts/src/settings.test.ts \
  apps/desktop/src/app/DesktopEnvironment.test.ts \
  apps/desktop/src/window/DesktopWindow.test.ts \
  apps/desktop/src/app/DesktopApp.test.ts \
  apps/desktop/src/app/DesktopTray.test.ts \
  apps/desktop/src/updates/DesktopUpdates.test.ts \
  apps/desktop/src/electron/ElectronUpdater.test.ts \
  apps/server/src/process/agentScope.test.ts \
  apps/server/src/cli/config.test.ts \
  apps/server/src/cli/thread.test.ts \
  apps/server/src/usage/UsageLimitsSummary.test.ts \
  apps/desktop/src/backend/DesktopBackendConfiguration.test.ts \
  apps/server/src/orchestration-v2/IdleCompaction.test.ts \
  apps/server/src/orchestration-v2/runtimeLayer.test.ts \
  scripts/lib/memory-headroom.test.ts \
  scripts/dev-runner.test.ts

# Only its schedule tests guard a retained change; the whole file takes minutes.
vp test run "${test_scope[@]}" apps/server/src/workflows/Workflows.test.ts -t schedule
