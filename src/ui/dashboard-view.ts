import { ItemView, Notice, Setting, type WorkspaceLeaf } from "obsidian";
import type AstralSyncPlugin from "../main";
import type { StartupMode, SyncStatus } from "../types";
import { shouldIgnoreVaultPath } from "../sync/engine";

export const ASTRAL_DASHBOARD_VIEW_TYPE = "astralsync-dashboard-view";

const STATUS_LABEL: Record<SyncStatus, string> = {
  "local-only": "Local only",
  "read-only": "Read-only",
  pending: "Not synced",
  syncing: "Working...",
  synced: "Synced",
  conflict: "Conflict",
  error: "Error",
};

/**
 * Clean Obsidian-native AstralSync Home view.
 * Uses native Setting rows and rounded groups with proper bottom safe-area padding.
 */
export class AstralDashboardView extends ItemView {
  private readonly plugin: AstralSyncPlugin;
  private driveCountdownEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: AstralSyncPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return ASTRAL_DASHBOARD_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "AstralSync";
  }

  override getIcon(): string {
    return "shield";
  }

  override async onOpen(): Promise<void> {
    this.registerInterval(
      window.setInterval(() => {
        this.updateDriveCountdownText();
      }, 1000),
    );
    await this.render();
  }

  private updateDriveCountdownText(): void {
    const el = this.driveCountdownEl;
    if (!el) return;
    const st = this.plugin.getDriveAutoSyncStatus();
    if (!st) {
      el.setText("");
      return;
    }
    if (st.needsKey && st.canAutoUnlock) {
      el.setText(
        st.keyError
          ? `Google Drive unlock failed, retrying: ${st.keyError}`
          : "Google Drive auto-sync unlocking...",
      );
    } else if (st.needsKey) {
      el.setText("Google Drive auto-sync waiting (tap Sync once to unlock)");
    } else if (st.running) {
      el.setText("Google Drive updating now...");
    } else if (st.dirty) {
      el.setText(`Google Drive updating in ${st.secondsLeft}s`);
    } else {
      el.setText(`Google Drive checking in ${st.secondsLeft}s`);
    }
  }

  async refresh(): Promise<void> {
    await this.render();
  }

  async render(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("astralsync-dashboard");

    const s = this.plugin.state.settings;
    const p = this.plugin.state.pending;
    const status = this.plugin.syncEngine.getStatus();
    const mode = this.plugin.syncEngine.getStartupMode();
    const isReadOnly = mode === "read-only";
    const isGitHub = s.primaryProvider === "github";
    const pushLabel = isGitHub ? "Push" : "Sync now";
    const scopes = Object.values(this.plugin.lockManager.getScopes());
    const unlockedCount = this.plugin.lockManager.getUnlockedScopeIds().length;
    const progress = this.plugin.getSyncProgress();

    const isVaultLocked = this.plugin.isVaultLocked();
    const remoteBusy = this.plugin.isActionBusy("remote-sync");
    const exportBusy = this.plugin.isActionBusy("export");
    const lockBusy = this.plugin.isActionBusy("lock-op");

    // Header
    const header = container.createDiv({ cls: "astralsync-dash-header" });
    header.createEl("h2", { text: "AstralSync" });
    const headerActions = header.createDiv({ cls: "astralsync-dash-header-actions" });
    if (isVaultLocked) {
      const unlockVaultBtn = headerActions.createEl("button", {
        text: "Unlock",
        cls: "mod-cta",
      });
      unlockVaultBtn.disabled = lockBusy;
      unlockVaultBtn.addEventListener("click", () => {
        if (unlockVaultBtn.disabled) return;
        this.plugin.openMasterPasswordPage({ showModeStep: false });
      });
    } else {
      const lockVaultBtn = headerActions.createEl("button", {
        text: "Lock",
        cls: "astralsync-btn-danger-outline",
      });
      lockVaultBtn.disabled = isReadOnly || lockBusy;
      lockVaultBtn.addEventListener("click", () => {
        if (lockVaultBtn.disabled) return;
        lockVaultBtn.disabled = true;
        void this.plugin.lockVaultFromHome().finally(() => void this.render());
      });
    }
    const refreshBtn = headerActions.createEl("button", { text: "Refresh" });
    refreshBtn.addEventListener("click", () => {
      void this.render().then(() => new Notice("Dashboard refreshed."));
    });
    if (!isVaultLocked) {
      container.createDiv({
        cls: "astralsync-lock-hint",
        text: "Lock the vault before exiting to keep your files encrypted on disk.",
      });
    }

    // Status card (single clean rounded container)
    const statusGroup = container.createDiv({ cls: "astralsync-status-card" });
    const badgeRow = statusGroup.createDiv({ cls: "astralsync-badge-row" });
    badgeRow.createSpan({
      cls: `astralsync-badge astralsync-badge-${status}`,
      text: STATUS_LABEL[status],
    });
    if (isVaultLocked) {
      badgeRow.createSpan({
        cls: "astralsync-badge astralsync-badge-error",
        text: "Vault locked",
      });
    }
    badgeRow.createSpan({
      cls: "astralsync-badge",
      text:
        scopes.length === 0
          ? "No locks"
          : unlockedCount > 0
            ? `${unlockedCount}/${scopes.length} unlocked`
            : `${scopes.length} locked`,
    });
    badgeRow.createSpan({
      cls: "astralsync-badge",
      text: s.paused ? "Paused" : `Mode: ${mode}`,
    });
    if (s.encryptedBackup === false) {
      badgeRow.createSpan({
        cls: "astralsync-badge astralsync-badge-error",
        text: "Unencrypted backup",
      });
    }

    const providerSummary =
      s.primaryProvider === "github"
        ? s.github.token
          ? `GitHub: ${s.github.repo || "no repo selected"}`
          : "GitHub: not connected"
        : s.primaryProvider === "gdrive"
          ? s.gdrive.accessToken || s.gdrive.refreshToken
            ? "Google Drive: connected"
            : "Google Drive: not connected"
          : "Local only";

    const meta = statusGroup.createDiv({ cls: "astralsync-meta-line" });
    meta.createSpan({ text: providerSummary });
    meta.createSpan({
      text: s.lastSyncedAt
        ? `Last: ${new Date(s.lastSyncedAt).toLocaleString()}`
        : "Last: never",
    });
    meta.createSpan({
      text: `Pending: ${p.pendingLocalChanges.length} | Conflicts: ${p.queuedConflicts.length}`,
    });
    if (s.primaryProvider === "gdrive" && mode === "edit" && !s.paused) {
      this.driveCountdownEl = meta.createSpan();
      this.updateDriveCountdownText();
    } else {
      this.driveCountdownEl = null;
    }

    if (progress.active || progress.percent > 0) {
      const wrap = statusGroup.createDiv({ cls: "astralsync-progress-wrap" });
      const bar = wrap.createDiv({ cls: "astralsync-progress-bar" });
      const fill = bar.createDiv({ cls: "astralsync-progress-fill" });
      fill.setCssProps({ width: `${Math.max(0, Math.min(100, progress.percent))}%` });
      wrap.createDiv({
        cls: "astralsync-progress-text",
        text: `${progress.percent}% - ${progress.step}`,
      });
    }

    if (p.lastError) {
      const err = statusGroup.createDiv({ cls: "astralsync-warning-banner astralsync-error-box" });
      err.setText(p.lastError);
    }

    const skipped = p.skippedLargeFiles ?? [];
    if (skipped.length > 0) {
      const limitMiB = Math.max(1, Math.floor(s.maxEncryptFileMiB ?? 15));
      const hasDecrypt = skipped.some((f) => f.operation === "decrypt");
      const hasEncOrPush = skipped.some((f) => f.operation === "encrypt" || f.operation === "push");
      const warn = statusGroup.createDiv({ cls: "astralsync-warning-banner astralsync-error-box" });
      const title = warn.createDiv({
        cls: "astralsync-warning-title",
        text: `${skipped.length} file(s) over ${limitMiB} MiB were skipped`,
      });
      void title;
      const bodyText = hasDecrypt && !hasEncOrPush
        ? `Still encrypted (not corrupted). Decrypt on Desktop, via scripts/offline-decrypt.mjs, or raise the limit in Settings.`
        : `Not encrypted or uploaded unencrypted. Reduce file size, move/remove them, or raise the limit in Settings (safe mainly on Desktop; mobile Android/iOS should keep 15 MiB).`;
      warn.createDiv({ cls: "astralsync-warning-desc", text: bodyText });

      const preview = warn.createDiv({ cls: "astralsync-skipped-list" });
      for (const f of skipped.slice(0, 5)) {
        const mib = (f.sizeBytes / (1024 * 1024)).toFixed(1);
        const item = preview.createDiv({ cls: "astralsync-skipped-item" });
        item.createDiv({ cls: "astralsync-skipped-path", text: f.path });
        item.createDiv({ cls: "astralsync-skipped-meta", text: `${mib} MiB (${f.operation})` });
      }
      if (skipped.length > 5) {
        preview.createDiv({
          cls: "astralsync-skipped-meta",
          text: `...and ${skipped.length - 5} more file(s).`,
        });
      }

      const actions = warn.createDiv({ cls: "astralsync-button-row" });
      const viewBtn = actions.createEl("button", { text: "View all" });
      viewBtn.addEventListener("click", () => this.plugin.openSkippedFilesModal());
      const dismissBtn = actions.createEl("button", { text: "Dismiss" });
      dismissBtn.addEventListener("click", () => {
        void this.plugin.dismissSkippedWarnings().finally(() => void this.render());
      });
    }

    // Mode switcher: Edit (purple), Pull, Read-only
    const modeRow = statusGroup.createDiv({ cls: "astralsync-mode-switcher" });
    const modes: Array<{ mode: StartupMode; label: string }> = [
      { mode: "edit", label: "Edit" },
      { mode: "pull", label: "Pull" },
      { mode: "read-only", label: "Read-only" },
    ];
    for (const m of modes) {
      const btn = modeRow.createEl("button", {
        text: m.label,
        cls: m.mode === "edit" && mode === "edit" ? "mod-cta" : mode === m.mode ? "astralsync-btn-selected" : "",
      });
      btn.addEventListener("click", () => {
        this.plugin.setStartupModeFromUi(m.mode);
        void this.render();
      });
    }

    // Sync group (native Obsidian Setting rows)
    const syncSection = container.createDiv({ cls: "astralsync-group" });
    syncSection.createDiv({ cls: "astralsync-group-title", text: "Sync" });

    new Setting(syncSection)
      .setName(pushLabel)
      .setDesc(
        isGitHub
          ? "Press Push to initiate primary and secondary backup. Secondary backup is not auto-initiated."
          : "Press Sync now to initiate primary and secondary backup. Secondary backup is not auto-initiated.",
      )
      .addButton((b) => {
        b.setButtonText(remoteBusy ? (isGitHub ? "Pushing..." : "Syncing...") : pushLabel).setDisabled(
          isReadOnly || s.primaryProvider === "none" || remoteBusy,
        );
        if (mode === "edit" && s.primaryProvider !== "none" && !remoteBusy) b.setCta();
        b.onClick(() => {
          if (b.buttonEl.disabled) return;
          b.setDisabled(true);
          void this.plugin.syncNowManual().finally(() => void this.render());
        });
      });

    new Setting(syncSection)
      .setName("Pull latest")
      .setDesc("Check for remote changes and review differences before applying.")
      .addButton((b) =>
        b
          .setButtonText("Pull")
          .setDisabled(isReadOnly || s.primaryProvider === "none" || remoteBusy)
          .onClick(() => {
            if (b.buttonEl.disabled) return;
            b.setDisabled(true);
            void this.plugin.pullAndShowDifferences().finally(() => void this.render());
          }),
      );

    if (isGitHub && s.primaryProvider === "github") {
      new Setting(syncSection)
        .setName("Restore from commit")
        .setDesc("Pick an older commit to preview or recover deleted/changed notes.")
        .addButton((b) =>
          b
            .setButtonText("History")
            .setDisabled(isReadOnly || !s.github.token || remoteBusy)
            .onClick(() => {
              if (b.buttonEl.disabled) return;
              b.setDisabled(true);
              void this.plugin.openCommitRecoveryPicker().finally(() => void this.render());
            }),
        );
    }

    new Setting(syncSection)
      .setName("Export backup")
      .setDesc("Save one offline-decryptable .asexport archive.")
      .addButton((b) =>
        b
          .setButtonText(exportBusy ? "Exporting..." : "Export")
          .setDisabled(exportBusy)
          .onClick(() => {
            if (b.buttonEl.disabled) return;
            b.setDisabled(true);
            void this.plugin.runEncryptedExport().finally(() => void this.render());
          }),
      );

    // Locks group
    const lockSection = container.createDiv({ cls: "astralsync-group" });
    lockSection.createDiv({ cls: "astralsync-group-title", text: "Locks" });

    new Setting(lockSection)
      .setName("Lock file")
      .setDesc("Encrypt a single note or attachment on this device.")
      .addButton((b) =>
        b
          .setButtonText("Choose")
          .setDisabled(isReadOnly || lockBusy)
          .onClick(async () => {
            if (b.buttonEl.disabled) return;
            b.setDisabled(true);
            try {
              const files = (await this.plugin.storage.listVaultFiles()).filter(
                (f) => !shouldIgnoreVaultPath(f, this.plugin.getConfigDir()),
              );
              if (files.length === 0) {
                new Notice("No files in vault.");
                return;
              }
              this.plugin.openNotePickerForLock(files);
            } finally {
              b.setDisabled(isReadOnly || this.plugin.isActionBusy("lock-op"));
            }
          }),
      );

    const folders = this.plugin.listVaultFolders();
    let selectedFolder = folders[0] ?? "";
    new Setting(lockSection)
      .setName("Lock folder")
      .setDesc("Encrypt files inside the selected folder.")
      .addDropdown((dd) => {
        if (folders.length === 0) {
          dd.addOption("", "No folders").setDisabled(true);
        } else {
          for (const f of folders) dd.addOption(f, f);
          dd.setValue(selectedFolder).onChange((v) => {
            selectedFolder = v;
          });
        }
      })
      .addButton((b) =>
        b
          .setButtonText("Lock")
          .setDisabled(isReadOnly || folders.length === 0 || lockBusy)
          .onClick(() => {
            if (!selectedFolder || b.buttonEl.disabled) return;
            b.setDisabled(true);
            void this.plugin.lockTarget("folder", selectedFolder).finally(() => void this.render());
          }),
      );

    new Setting(lockSection)
      .setName("Lock vault")
      .setDesc("Encrypt the entire vault.")
      .addButton((b) =>
        b
          .setButtonText("Lock vault")
          .setDestructive()
          .setDisabled(isReadOnly || isVaultLocked || lockBusy)
          .onClick(() => {
            if (b.buttonEl.disabled) return;
            b.setDisabled(true);
            void this.plugin.lockVaultFromHome().finally(() => void this.render());
          }),
      );

    if (unlockedCount > 0) {
      new Setting(lockSection)
        .setName("Lock all open scopes")
        .setDesc("Clear unlocked keys from memory immediately.")
        .addButton((b) =>
          b.setButtonText("Lock all").onClick(() => {
            void this.plugin.lockAllNow().finally(() => void this.render());
          }),
        );
    }

    if (scopes.length > 0) {
      for (const scope of scopes) {
        const isOpen = this.plugin.lockManager.isScopeUnlocked(scope.scopeId);
        const label = this.plugin.lockManager.getScopeDisplayLabel(scope);

        new Setting(lockSection)
          .setName(label)
          .setDesc(isOpen ? "Unlocked in memory" : "Locked (contents encrypted; name stays visible on disk)")
          .addButton((b) =>
            b.setButtonText(isOpen ? "Lock" : "Unlock").onClick(() => {
              void (async () => {
                if (isOpen) {
                  this.plugin.lockManager.lockScope(scope.scopeId);
                  this.plugin.refreshLockedViews();
                } else {
                  await this.plugin.promptUnlockScope(scope.scopeId, label);
                }
                await this.render();
              })();
            }),
          )
          .addButton((b) =>
            b
              .setButtonText("Remove")
              .setDestructive()
              .setDisabled(isReadOnly || lockBusy)
              .onClick(() => {
                if (b.buttonEl.disabled) return;
                b.setDisabled(true);
                void this.plugin
                  .removeLockScopeWithBackup(scope.scopeId)
                  .catch((err) => {
                    new Notice(`Remove lock failed: ${err instanceof Error ? err.message : String(err)}`, 8000);
                  })
                  .finally(() => void this.render());
              }),
          );
      }
    }

    // Balanced 3x2 footer grid above mobile bottom pill toolbar
    const footer = container.createDiv({ cls: "astralsync-footer-grid" });
    const addLink = (text: string, onClick: () => void) => {
      const b = footer.createEl("button", { text });
      b.addEventListener("click", onClick);
    };
    addLink("Settings", () => this.plugin.openSettingsTab());
    addLink("Pending", () => this.plugin.openPendingModal());
    addLink(s.paused ? "Resume" : "Pause", () => {
      void (async () => {
        s.paused = !s.paused;
        await this.plugin.savePluginState();
        this.plugin.restartAutoDriveTimer();
        await this.render();
      })();
    });
    addLink("Setup", () => this.plugin.openSetupWizard());
    addLink("Guide", () => this.plugin.openGuideModal());
    addLink("Warnings", () => this.plugin.openWarningsModal());
  }
}
