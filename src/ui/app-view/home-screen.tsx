/**
 * app-view/home-screen.tsx — one job: render the empty-session home screen: hero logo, toast, the
 * prompt box, the update banner / progress / result lines and the status bar with the version.
 * Stateless: every value comes from the view model; the JSX is App's, moved verbatim.
 */
import { HeroLogo } from "../components/hero-logo.js";
import { Toast } from "../components/Toast.js";
import { PromptBox } from "../components/prompt-box.js";
import { StatusBar } from "../status-bar/index.js";
import os from "os";
import type { Agent } from "../../orchestrator/orchestrator.js";
import type { AppStartupConfig } from "../types.js";
import type { AppViewModel } from "../use-app-logic.js";

export interface HomeScreenProps {
  vm: AppViewModel;
  agent: Agent;
  startupConfig: AppStartupConfig;
}

export function HomeScreen({ vm, agent, startupConfig }: HomeScreenProps) {
  const {
    activeToast,
    blockPrompt,
    contextStats,
    councilStatuses,
    councilSteerMode,
    dismissToast,
    filteredSlashItems,
    handlePaste,
    handleSubmit,
    inputRef,
    isProcessing,
    isUpdating,
    modalKeyboardOwner,
    modeInfo,
    model,
    modelInfo,
    pasteBlocks,
    runUpdateFromUi,
    sandboxMode,
    showApiKeyModal,
    showModelPicker,
    showPlanPanel,
    showSandboxPicker,
    showSlashMenu,
    showWalletPicker,
    slashInputIsMatched,
    slashMenuIndex,
    slashSearchQuery,
    t,
    typeahead,
    updateInfo,
    updateOutput,
    width,
  } = vm;
  return (
    <>
      <box flexGrow={1} alignItems="center" paddingLeft={2} paddingRight={2}>
        <box flexGrow={1} minHeight={0} />
        <box flexShrink={0} alignItems="center">
          <HeroLogo t={t} />
        </box>
        <box height={1} minHeight={0} flexShrink={1} />
        <box width="100%" maxWidth={75} flexShrink={0}>
          {activeToast ? (
            <box marginBottom={1} flexShrink={0}>
              <Toast
                key={activeToast.id}
                level={activeToast.level}
                text={activeToast.text}
                theme={t}
                onDismiss={dismissToast}
              />
            </box>
          ) : null}
          <PromptBox
            t={t}
            inputRef={inputRef}
            isProcessing={isProcessing}
            councilLive={councilStatuses.length > 0}
            steerMode={councilSteerMode}
            showModelPicker={showModelPicker}
            showSandboxPicker={showSandboxPicker}
            showWalletPicker={showWalletPicker}
            showSlashMenu={showSlashMenu}
            showPlanQuestions={showPlanPanel}
            showApiKeyModal={showApiKeyModal}
            blockPrompt={blockPrompt}
            modalOwnsKeyboard={modalKeyboardOwner !== null}
            onSubmit={handleSubmit}
            onPaste={handlePaste}
            pasteBlocks={pasteBlocks}
            modeInfo={modeInfo}
            model={model}
            modelInfo={modelInfo}
            contextStats={contextStats}
            placeholder={"What are we building?"}
            typeahead={typeahead}
            slashItems={filteredSlashItems}
            slashSelectedIndex={slashMenuIndex}
            slashInputIsMatched={slashInputIsMatched}
            composerValue={showSlashMenu ? `/${slashSearchQuery}` : undefined}
          />
        </box>
        <box height={2} minHeight={0} flexShrink={1} />
        <box flexGrow={1} minHeight={0} />
      </box>
      {updateInfo?.hasUpdate && (
        <box paddingLeft={2} paddingRight={2} flexDirection="row" flexShrink={0} onMouseDown={() => runUpdateFromUi()}>
          <text fg="#f59e0b">
            {"┃ Update available: v"}
            {startupConfig.version}
            {" → "}
            {/* A source checkout has no next version — see latestLabel. */}
            {updateInfo.latestLabel ?? `v${updateInfo.latestVersion}`}
            {" — click or run /update to install"}
          </text>
        </box>
      )}
      {isUpdating && (
        <box paddingLeft={2} paddingRight={2} flexDirection="row" flexShrink={0}>
          <text fg="#f59e0b">{"┃ Updating..."}</text>
        </box>
      )}
      {updateOutput && !isUpdating && (
        <box paddingLeft={2} paddingRight={2} flexDirection="row" flexShrink={0}>
          <text fg={updateOutput.startsWith("Update complete") ? "#22c55e" : "#ef4444"}>
            {"┃ "}
            {updateOutput}
          </text>
        </box>
      )}
      <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexShrink={0}>
        <StatusBar
          width={width - 4}
          cwd={agent.getCwd().replace(os.homedir(), "~")}
          sandbox={sandboxMode === "shuru"}
          version={startupConfig.version}
        />
      </box>
    </>
  );
}
