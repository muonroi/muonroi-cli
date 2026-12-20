/**
 * app-view/modals-layer.tsx — one job: render the overlay modals and setup cards App owns (API key,
 * update, MCP needs-key / EE connect / LSP setup cards, MCP browser + editor, schedules, worker approval,
 * jobs, sub-agents browser + editor, model / session / wallet / sandbox pickers, connect, Telegram token
 * and pair). Stateless: every value comes from the view model; the JSX is App's, moved verbatim.
 */
import { ApiKeyModal } from "../modals/api-key-modal.js";
import { UpdateModal } from "../modals/update-modal.js";
import { McpNeedsKeyCard } from "../modals/mcp-needs-key-card.js";
import { buildNeedsKeyActions } from "../needs-key-controller.js";
import { EeConnectCard } from "../modals/ee-connect-card.js";
import { buildEeConnectActions } from "../ee-connect-controller.js";
import { LspSetupCard } from "../modals/lsp-setup-card.js";
import { buildLspSetupLanguages } from "../lsp-setup-controller.js";
import { McpBrowserModal, McpEditorModal } from "../mcp-modal";
import { ScheduleBrowserModal } from "../schedule-modal";
import { WalletPickerModal, WorkerApprovalPanel } from "../modals/wallet-picker-modal.js";
import { JobsModal } from "../modals/jobs-modal.js";
import { SubagentEditorModal, SubagentsBrowserModal } from "../agents-modal";
import { formatSubagentName } from "../../utils/subagent-display";
import { ModelPickerModal } from "../modals/model-picker-modal.js";
import { SessionPickerModal } from "../modals/session-picker-modal.js";
import { SandboxPickerModal } from "../modals/sandbox-picker-modal.js";
import { ConnectModal, TelegramPairModal, TelegramTokenModal } from "../modals/connect-modal.js";
import { CONNECT_CHANNELS } from "../constants.js";
import type { AppStartupConfig } from "../types.js";
import type { AppViewModel } from "../use-app-logic.js";

export interface ModalsLayerProps {
  vm: AppViewModel;
  startupConfig: AppStartupConfig;
}

export function ModalsLayer({ vm, startupConfig }: ModalsLayerProps) {
  const {
    agentRows,
    agentsEditorDraft,
    agentsEditorError,
    agentsEditorField,
    agentsEditorModelIndex,
    agentsEditorSyncKey,
    agentsModalIndex,
    agentsSearchQuery,
    apiKeyError,
    apiKeyInputRef,
    apiKeyPrompt,
    configuredProviders,
    connectModalIndex,
    defaultProvider,
    disabledModels,
    disabledProviders,
    editingMcpId,
    editingSubagent,
    eeConnectError,
    eeConnectIndex,
    eeConnectInputRef,
    eeConnectMode,
    eeConnectVisible,
    filteredModels,
    height,
    jobRows,
    jobsExpandedId,
    jobsModalIndex,
    lspSetupCursor,
    lspSetupDetected,
    lspSetupMode,
    lspSetupSelected,
    lspSetupStatuses,
    lspSetupVisible,
    mcpArgsRef,
    mcpCommandRef,
    mcpCwdRef,
    mcpEditorDraft,
    mcpEditorError,
    mcpEditorField,
    mcpEditorSyncKey,
    mcpEnvRef,
    mcpHeadersRef,
    mcpLabelRef,
    mcpModalIndex,
    mcpRows,
    mcpSearchQuery,
    mcpUrlRef,
    modalKeyboardOwner,
    model,
    modelPickerFocus,
    modelPickerIndex,
    modelSearchQuery,
    needsKeyError,
    needsKeyIndex,
    needsKeyInputRef,
    needsKeyMode,
    needsKeyQueue,
    oauthLogin,
    oauthProviders,
    pendingPaymentApproval,
    providerChipIndex,
    providersWithKey,
    reasoningEffortByModel,
    sandboxMode,
    sandboxSettings,
    sandboxSettingsEditBuffer,
    sandboxSettingsEditing,
    sandboxSettingsFocusIndex,
    scheduleModalIndex,
    scheduleRows,
    scheduleSearchQuery,
    sessionPickerIndex,
    sessionPickerList,
    showAgentsEditor,
    showAgentsModal,
    showApiKeyModal,
    showConnectModal,
    showJobsModal,
    showMcpEditor,
    showMcpModal,
    showModelPicker,
    showSandboxPicker,
    showScheduleModal,
    showSessionPicker,
    showTelegramPairModal,
    showTelegramTokenModal,
    showUpdateModal,
    showWalletPicker,
    subagentInstructionRef,
    subagentNameRef,
    submitApiKey,
    submitEeConnectToken,
    submitMcpEditor,
    submitNeedsKeyKey,
    submitSubagentEditor,
    submitTelegramPair,
    submitTelegramToken,
    t,
    telegramPairError,
    telegramPairInputRef,
    telegramTokenError,
    telegramTokenInputRef,
    updateInfo,
    walletDisplayInfo,
    walletFocusIndex,
    walletSettings,
    width,
    workerApprovalScrollRef,
  } = vm;
  return (
    <>
      {showApiKeyModal && (
        <ApiKeyModal
          focused={modalKeyboardOwner === "api-key-modal"}
          t={t}
          width={width}
          height={height}
          inputRef={apiKeyInputRef}
          error={apiKeyError}
          onSubmit={submitApiKey}
        />
      )}
      {showUpdateModal && updateInfo && (
        <UpdateModal
          focused={modalKeyboardOwner === "update-modal"}
          t={t}
          width={width}
          height={height}
          currentVersion={startupConfig.version}
          latestVersion={updateInfo.latestVersion}
          latestLabel={updateInfo.latestLabel}
        />
      )}
      {needsKeyQueue.length > 0 && needsKeyQueue[0] && (
        <McpNeedsKeyCard
          focused={modalKeyboardOwner === "mcp-needs-key-card"}
          t={t}
          width={width}
          height={height}
          server={needsKeyQueue[0]}
          actions={buildNeedsKeyActions(needsKeyQueue[0])}
          selectedIndex={needsKeyIndex}
          mode={needsKeyMode}
          inputRef={needsKeyInputRef}
          error={needsKeyError}
          onSubmitKey={submitNeedsKeyKey}
        />
      )}
      {eeConnectVisible && needsKeyQueue.length === 0 && (
        <EeConnectCard
          focused={modalKeyboardOwner === "ee-connect-card"}
          t={t}
          width={width}
          height={height}
          actions={buildEeConnectActions()}
          selectedIndex={eeConnectIndex}
          mode={eeConnectMode}
          inputRef={eeConnectInputRef}
          error={eeConnectError}
          onSubmitToken={submitEeConnectToken}
        />
      )}
      {lspSetupVisible && needsKeyQueue.length === 0 && !eeConnectVisible && (
        <LspSetupCard
          focused={modalKeyboardOwner === "lsp-setup-card"}
          t={t}
          width={width}
          height={height}
          languages={buildLspSetupLanguages()}
          selectedIds={lspSetupSelected}
          detectedIds={lspSetupDetected}
          cursorIndex={lspSetupCursor}
          mode={lspSetupMode}
          statuses={lspSetupStatuses}
        />
      )}
      {showMcpModal && !showMcpEditor && (
        <McpBrowserModal
          focused={modalKeyboardOwner === "mcp-modal"}
          t={t}
          width={width}
          height={height}
          selectedIndex={mcpModalIndex}
          searchQuery={mcpSearchQuery}
          rows={mcpRows}
        />
      )}
      {showMcpEditor && (
        <McpEditorModal
          focused={modalKeyboardOwner === "mcp-editor"}
          t={t}
          width={width}
          height={height}
          draft={mcpEditorDraft}
          focusedField={mcpEditorField}
          syncKey={mcpEditorSyncKey}
          error={mcpEditorError}
          title={editingMcpId ? "Edit MCP Server" : "Add MCP Server"}
          labelRef={mcpLabelRef}
          urlRef={mcpUrlRef}
          headersRef={mcpHeadersRef}
          commandRef={mcpCommandRef}
          argsRef={mcpArgsRef}
          cwdRef={mcpCwdRef}
          envRef={mcpEnvRef}
          onSubmit={submitMcpEditor}
        />
      )}
      {showScheduleModal && (
        <ScheduleBrowserModal
          focused={modalKeyboardOwner === "schedule-modal"}
          t={t}
          width={width}
          height={height}
          selectedIndex={scheduleModalIndex}
          searchQuery={scheduleSearchQuery}
          rows={scheduleRows}
        />
      )}
      {pendingPaymentApproval?.workerApproval && (
        <WorkerApprovalPanel
          t={t}
          width={width}
          height={height}
          request={pendingPaymentApproval.workerApproval}
          selected={pendingPaymentApproval.selected}
          focused={modalKeyboardOwner === "payment-approval"}
          previewRef={workerApprovalScrollRef}
        />
      )}
      {showJobsModal && (
        <JobsModal
          focused={modalKeyboardOwner === "jobs-modal"}
          t={t}
          width={width}
          height={height}
          rows={jobRows}
          selectedIndex={jobsModalIndex}
          expandedId={jobsExpandedId}
        />
      )}
      {showAgentsModal && !showAgentsEditor && (
        <SubagentsBrowserModal
          focused={modalKeyboardOwner === "subagents-modal"}
          t={t}
          width={width}
          height={height}
          selectedIndex={agentsModalIndex}
          searchQuery={agentsSearchQuery}
          rows={agentRows}
        />
      )}
      {showAgentsEditor && (
        <SubagentEditorModal
          focused={modalKeyboardOwner === "subagent-editor"}
          key={`subagent-editor-${agentsEditorSyncKey}`}
          t={t}
          width={width}
          height={height}
          draft={agentsEditorDraft}
          focusedField={agentsEditorField}
          modelIndex={agentsEditorModelIndex}
          error={agentsEditorError}
          title={editingSubagent ? `Edit sub-agent: ${formatSubagentName(editingSubagent.name)}` : "Add sub-agent"}
          nameRef={subagentNameRef}
          instructionRef={subagentInstructionRef}
          onSubmit={submitSubagentEditor}
          showRemoveHint={!!editingSubagent}
        />
      )}
      {showModelPicker && (
        <ModelPickerModal
          focused={modalKeyboardOwner === "model-picker"}
          t={t}
          currentModel={model}
          selectedIndex={modelPickerIndex}
          width={width}
          height={height}
          searchQuery={modelSearchQuery}
          filteredModels={filteredModels}
          reasoningEffortByModel={reasoningEffortByModel}
          configuredProviders={configuredProviders}
          disabledProviders={disabledProviders}
          disabledModels={disabledModels}
          defaultProvider={defaultProvider}
          focus={modelPickerFocus}
          providerChipIndex={providerChipIndex}
          providersWithKey={providersWithKey}
          apiKeyPrompt={apiKeyPrompt}
          oauthProviders={oauthProviders}
          oauthLogin={oauthLogin}
        />
      )}
      {showSessionPicker && (
        <SessionPickerModal
          focused={modalKeyboardOwner === "session-picker"}
          t={t}
          sessions={sessionPickerList}
          focusIndex={sessionPickerIndex}
          width={width}
          height={height}
        />
      )}
      {showWalletPicker && (
        <WalletPickerModal
          focused={modalKeyboardOwner === "wallet-picker"}
          t={t}
          settings={walletSettings}
          walletInfo={walletDisplayInfo}
          focusIndex={walletFocusIndex}
          width={width}
          height={height}
        />
      )}
      {showSandboxPicker && (
        <SandboxPickerModal
          focused={modalKeyboardOwner === "sandbox-picker"}
          t={t}
          currentMode={sandboxMode}
          settings={sandboxSettings}
          focusIndex={sandboxSettingsFocusIndex}
          editing={sandboxSettingsEditing}
          editBuffer={sandboxSettingsEditBuffer}
          width={width}
          height={height}
        />
      )}
      {showConnectModal && (
        <ConnectModal
          focused={modalKeyboardOwner === "connect-modal"}
          t={t}
          width={width}
          height={height}
          selectedIndex={connectModalIndex}
          channels={CONNECT_CHANNELS}
        />
      )}
      {showTelegramTokenModal && (
        <TelegramTokenModal
          focused={modalKeyboardOwner === "telegram-token-modal"}
          t={t}
          width={width}
          height={height}
          inputRef={telegramTokenInputRef}
          error={telegramTokenError}
          onSubmit={submitTelegramToken}
        />
      )}
      {showTelegramPairModal && (
        <TelegramPairModal
          focused={modalKeyboardOwner === "telegram-pair-modal"}
          t={t}
          width={width}
          height={height}
          inputRef={telegramPairInputRef}
          error={telegramPairError}
          onSubmit={() => void submitTelegramPair()}
        />
      )}
    </>
  );
}
