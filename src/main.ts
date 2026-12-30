import {
  Notice,
  Platform,
  Plugin,
  TFile,
  TFolder,
  WorkspaceLeaf,
  requestUrl,
  type OpenViewState,
} from "obsidian";
import {
  DEFAULT_BACKGROUND_AUTO_LOCK_MINUTES,
  DEFAULT_GDRIVE_POLL_SECONDS,
  DEFAULT_GITHUB_COOLDOWN_SECONDS,
  DEFAULT_KDF_MEM_LIMIT,
  DEFAULT_KDF_OPS_LIMIT,
  DEFAULT_KEEP_LAST_COMMITS,
  MAX_SAFE_ENCRYPT_BYTES,
  type DiffAction,
  type DiffRow,
  type HttpClient,
  type LockScopeRecord,
  type PersistedPluginState,
  type StartupMode,
  type SyncManifest,
  type SyncStatus,
} from "./types";
import { bytesEqual, isMarkdownPath, normalizeVaultPath, utf8Decode } from "./crypto/encoding";
import {
  createBootGateHeader,
  randomUuid,
  verifyBootGatePassword,
  zeroBytes,
} from "./crypto/envelope";
import { createEncryptedExportArchive } from "./crypto/export-archive";
import {
  isBackgroundLockDue,
  normalizeBackgroundAutoLockMinutes,
} from "./lock/background-lock";
import {
  detectLockStateFromBytes,
  isPathWithinScope,
  LockManager,
} from "./lock/lock-manager";
import { ObsidianVaultStorage } from "./storage/obsidian-storage";
import { createObsidianHttpClient } from "./sync/http";
import { shouldIgnoreVaultPath, SyncEngine } from "./sync/engine";
import { GitHubSyncProvider } from "./sync/providers/github";
import { GoogleDriveSyncProvider } from "./sync/providers/gdrive";
import type { SyncProvider } from "./sync/providers/types";
import { BootGateOverlay, type BootGateUnlockResult } from "./ui/boot-gate";
import { ObsidianEditorBridge } from "./ui/editor-bridge";
import { ExplorerMaskManager } from "./ui/explorer-mask";
import {
  CommitPickerModal,
  ConfirmDestructiveModal,
  DiffPreviewModal,
  DiffTableModal,
  GuideModal,
  LockPasswordModal,
  NotePickerModal,
  PasswordPromptModal,
  PendingListModal,
  ProgressModal,
  SetupWizardModal,
  WarningsModal,
} from "./ui/modals";
import {
  ASTRAL_DASHBOARD_VIEW_TYPE,
  AstralDashboardView,
} from "./ui/dashboard-view";
import { AstralSyncSettingTab } from "./ui/settings";

function createGuardedOpenFile(
  orig: (file: TFile, openState?: OpenViewState) => Promise<void>,
  deps: {
    isBootLocked: () => boolean;
    findLockedBlockingScope: (path: string) => LockScopeRecord | null;
    isUnlockInFlight: () => boolean;
    setUnlockInFlight: (val: boolean) => void;
    unlockScopeAndRefresh: (
      scope: LockScopeRecord,
      targetFilePath?: string,
      opts?: { manageInFlight?: boolean },
    ) => Promise<boolean>;
  },
): (this: WorkspaceLeaf, file: TFile, openState?: OpenViewState) => Promise<void> {
  return function guardedOpenFile(
    this: WorkspaceLeaf,
    file: TFile,
    openState?: OpenViewState,
  ): Promise<void> {
    if (deps.isBootLocked()) {
      return Promise.resolve();
    }
    if (file && file.path) {
      const blockingScope = deps.findLockedBlockingScope(file.path);
      if (blockingScope) {
        if (!deps.isUnlockInFlight()) {
          deps.setUnlockInFlight(true);
          void deps.unlockScopeAndRefresh(blockingScope, file.path, { manageInFlight: false }).then((ok) => {
            deps.setUnlockInFlight(false);
            if (ok) {
              if (!isMarkdownPath(file.path)) {
                new Notice(
                  "Attachment unlocked in memory. Use Remove lock (or offline-decrypt) to view images/PDFs in Obsidian.",
                  6000,
                );
              }
              void orig.call(this, file, openState);
            }
          });
        }
        return Promise.resolve();
      }
    }
    return orig.call(this, file, openState);
  };
}

function createDefaultState(deviceId: string): PersistedPluginState {
  return {
    settings: {
      device: {
        deviceId,
        deviceName: "Obsidian Device",
      },
      kdf: {
        opsLimit: DEFAULT_KDF_OPS_LIMIT,
        memLimit: DEFAULT_KDF_MEM_LIMIT,
      },
      setupCompleted: false,
      encryptedBackup: true,
      useSamePasswordForLocks: true,
      bootGateHeader: null,
      bootFailedAttempts: 0,
      bootLockoutUntil: 0,
      promptStartupMode: true,
      idleLockMinutes: 2,
      backgroundAutoLockMinutes: DEFAULT_BACKGROUND_AUTO_LOCK_MINUTES,
      lastBackgroundAt: 0,
      vaultLocked: false,
      primaryProvider: "github",
      secondaryProvider: "gdrive",
      github: {
        authMethod: "pat",
        clientId: "",
        owner: "",
        repo: "",
        branch: "main",
        token: "",
        refreshToken: "",
        tokenExpiresAt: 0,
        connectedUser: "",
        keepLastNCommits: DEFAULT_KEEP_LAST_COMMITS,
        cooldownSeconds: DEFAULT_GITHUB_COOLDOWN_SECONDS,
      },
      gdrive: {
        clientId: "",
        clientSecret: "",
        accessToken: "",
        refreshToken: "",
        tokenExpiresAt: 0,
        rootFolderId: "",
        startPageToken: "",
        pollIntervalSeconds: DEFAULT_GDRIVE_POLL_SECONDS,
      },
      lastSyncedRevisionId: null,
      lastPushedRevisionId: null,
      lastSyncedAt: null,
      lastSyncedByDevice: null,
      lastSyncedByDeviceId: null,
      lastRemoteHeadRefSha: null,
      paused: false,
    },
    locks: {},
    baseManifest: null,
    pending: {
      queuedConflicts: [],
      pendingLocalChanges: [],
      lastAutoApplied: [],
      lastError: null,
      lastAttemptAt: null,
      rateLimitedUntil: 0,
    },
    sessionActiveUnlocked: false,
    sessionUnlockedAt: null,
  };
}

export default class AstralSyncPlugin extends Plugin {
  state!: PersistedPluginState;
  storage!: ObsidianVaultStorage;
  lockManager!: LockManager;
  syncEngine!: SyncEngine;
  httpClient!: HttpClient;
  editorBridge!: ObsidianEditorBridge;
  explorerMask!: ExplorerMaskManager;
  private bootGate: BootGateOverlay | null = null;

  private statusBarEl!: HTMLElement;
  private driveTimerId: number | null = null;
  private idleTimerId: number | null = null;
  private backgroundLockTimerId: number | null = null;
  private vaultLockInProgress = false;
  private lastActiveFilePath = "";
  private sessionMainPassword = ""; // memory-only, cleared on lockAll/unload/idle
  private syncProgress: { active: boolean; percent: number; step: string } = {
    active: false,
    percent: 0,
    step: "",
  };
  private unlockPromptInFlight = false;
  private origOpenFile: ((file: TFile, openState?: OpenViewState) => Promise<void>) | null = null;

  override async onload(): Promise<void> {
    await this.loadPluginState();
    this.storage = new ObsidianVaultStorage(this.app, this.getConfigDir());
    this.httpClient = createObsidianHttpClient(requestUrl);
    this.lockManager = new LockManager(this.state.locks, {
      deletedScopeIds: this.state.deletedScopeIds,
      previousSessionActiveUnlocked: this.state.sessionActiveUnlocked,
    });
    this.editorBridge = new ObsidianEditorBridge(
      this.app,
      this.lockManager,
      () => this.syncEngine?.getStartupMode() === "read-only",
    );
    this.editorBridge.enable();
    this.installOpenFileGuard();

    this.explorerMask = new ExplorerMaskManager({
      app: this.app,
      lockManager: this.lockManager,
      getStatusText: () => this.getCompactStatusText(),
      getStatusClass: () => `astralsync-badge-${this.syncEngine.getStatus()}`,
      getActionLabel: () =>
        this.state.settings.primaryProvider === "github" ? "Push" : "Sync",
      getIsVaultLocked: () => this.isVaultLocked(),
      onClickLockedScope: (scope, clickedPath) => {
        if (scope.scopeType === "vault") {
          this.openMasterPasswordPage({ showModeStep: false });
          return;
        }
        void this.unlockScopeAndRefresh(scope, clickedPath);
      },
      onOpenHome: () => {
        void this.openDashboard();
      },
      onPrimaryAction: () => {
        void this.syncNowManual();
      },
      onUnlockVault: () => {
        this.openMasterPasswordPage({ showModeStep: false });
      },
    });

    this.syncEngine = new SyncEngine({
      storage: this.storage,
      lockManager: this.lockManager,
      getSettings: () => this.state.settings,
      getPending: () => this.state.pending,
      getBaseManifest: () => this.state.baseManifest,
      setBaseManifest: (m) => {
        this.state.baseManifest = m;
      },
      persistState: () => this.savePluginState(),
      onStatusChange: (status, msg) => this.updateStatusBar(status, msg),
      getConfigDir: () => this.getConfigDir(),
    });

    this.rebuildProviders();

    if (this.state.sessionDirtyWriteInProgress) {
      this.state.sessionDirtyWriteInProgress = false;
      this.state.sessionActiveUnlocked = false;
      this.state.sessionUnlockedAt = null;
      await this.savePluginState();
      new Notice("Recovered from an interrupted save. Everything is locked; check backups if needed.", 7000);
    } else if (this.state.sessionActiveUnlocked) {
      // Normal close/OS kill while unlocked: silently ensure locked on next launch (no false crash alarm!).
      this.state.sessionActiveUnlocked = false;
      this.state.sessionUnlockedAt = null;
      await this.savePluginState();
    }
    this.lockManager.clearCrashRecoveryFlag();

    this.registerView(
      ASTRAL_DASHBOARD_VIEW_TYPE,
      (leaf) => new AstralDashboardView(leaf, this),
    );

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("astralsync-status-bar");
    this.statusBarEl.addEventListener("click", () => void this.openDashboard());
    this.updateStatusBar(this.syncEngine.getStatus());

    this.addRibbonIcon("shield", "AstralSync", () => {
      void this.openDashboard();
    });

    this.registerCommands();
    this.registerFileMenu();
    this.addSettingTab(new AstralSyncSettingTab(this.app, this));

    const recordBackgroundTimestamp = () => {
      if (!this.isVaultLocked()) {
        this.state.settings.lastBackgroundAt = Date.now();
        void this.savePluginState();
      }
    };
    const clearOnExit = () => {
      recordBackgroundTimestamp();
      this.clearBackgroundAutoLockTimer();
      this.sessionMainPassword = "";
      this.lockManager.lockAll();
      this.syncEngine.clearSyncKey();
      this.state.sessionActiveUnlocked = false;
      this.state.sessionUnlockedAt = null;
      void this.savePluginState();
    };
    this.registerDomEvent(window, "beforeunload", clearOnExit);
    this.registerDomEvent(window, "pagehide", recordBackgroundTimestamp);
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        recordBackgroundTimestamp();
        this.rescheduleBackgroundAutoLock();
      } else {
        this.clearBackgroundAutoLockTimer();
        void this.checkBackgroundAutoLockOnResume();
      }
    });
    this.registerDomEvent(window, "focus", () => {
      if (document.visibilityState === "visible") {
        void this.checkBackgroundAutoLockOnResume();
      }
    });

    // Enforce Read-only preview mode AND prompt unlock when opening locked notes!
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (!file || !(file instanceof TFile)) return;
        if (this.bootGate?.isLocked()) return;
        this.lastActiveFilePath = file.path;
        void (async () => {
          try {
            if (this.syncEngine.getStartupMode() === "read-only") {
              await this.enforceReadOnlyViews();
            }
            if (file.stat.size > MAX_SAFE_ENCRYPT_BYTES) {
              return;
            }
            const bytes = await this.storage.readBytes(file.path);
            const det = detectLockStateFromBytes(file.path, bytes);
            if (
              det.lockState === "locked" &&
              det.scopeId &&
              !this.lockManager.isScopeUnlocked(det.scopeId)
            ) {
              if (this.unlockPromptInFlight) return;
              this.unlockPromptInFlight = true;
              try {
                const ok = await this.promptUnlockFile(file.path);
                if (ok) {
                  if (!isMarkdownPath(file.path)) {
                    new Notice(
                      "Attachment unlocked in memory. Use Remove lock (or offline-decrypt) to view images/PDFs in Obsidian.",
                      6000,
                    );
                  }
                  await this.reloadOpenViewsForPath(file.path);
                }
              } finally {
                this.unlockPromptInFlight = false;
              }
            }
          } catch (err) {
            new Notice(
              `Could not check lock state for "${file.path}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        })();
      }),
    );

    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.explorerMask.update();
        if (this.syncEngine.getStartupMode() === "read-only") {
          void this.enforceReadOnlyViews();
        }
      }),
    );

    // Keep unlocked scopes alive while the user is actively interacting with Obsidian.
    const touchIfUnlocked = () => {
      if (this.lockManager.hasUnlockedScopes()) {
        this.lockManager.touchActivity();
      }
    };
    this.registerDomEvent(document, "pointerdown", touchIfUnlocked, { passive: true });
    this.registerDomEvent(document, "keydown", touchIfUnlocked);
    this.registerEvent(
      this.app.workspace.on("editor-change", touchIfUnlocked),
    );

    // Idle auto-lock check every 15s (keeps sessionMainPassword only while background
    // auto-lock is enabled so the 10-minute background timer can still encrypt files).
    this.idleTimerId = window.setInterval(() => {
      void (async () => {
        const locked = this.lockManager.checkIdleLock(
          this.state.settings.idleLockMinutes,
        );
        if (locked) {
          if (normalizeBackgroundAutoLockMinutes(this.state.settings.backgroundAutoLockMinutes) === 0) {
            this.sessionMainPassword = "";
          }
          await this.markSessionLockState(false);
          this.refreshLockedViews();
          new Notice("AstralSync auto-locked open note/folder scopes after idle timeout.");
        }
      })();
    }, 15_000);
    this.registerInterval(this.idleTimerId);

    this.app.workspace.onLayoutReady(() => {
      this.explorerMask.attach();
      if (!this.state.settings.setupCompleted) {
        this.openSetupWizard();
      } else {
        const s = this.state.settings;
        const mins = normalizeBackgroundAutoLockMinutes(s.backgroundAutoLockMinutes);
        if (!s.vaultLocked && isBackgroundLockDue(s.lastBackgroundAt, Date.now(), mins)) {
          s.vaultLocked = true;
          s.lastBackgroundAt = 0;
          void this.savePluginState();
          new Notice(
            `More than ${mins} minute(s) passed while closed. Enter your master password to continue (click Lock before closing to encrypt files on disk).`,
            8000,
          );
        }
        this.launchStartupOverlay();
      }
    });
  }

  isVaultLocked(): boolean {
    if (this.state.settings.vaultLocked) return true;
    return Object.values(this.lockManager.getScopes()).some(
      (s) => s.scopeType === "vault" && !this.lockManager.isScopeUnlocked(s.scopeId),
    );
  }

  private clearBackgroundAutoLockTimer(): void {
    if (this.backgroundLockTimerId !== null) {
      window.clearTimeout(this.backgroundLockTimerId);
      this.backgroundLockTimerId = null;
    }
  }

  rescheduleBackgroundAutoLock(): void {
    this.clearBackgroundAutoLockTimer();
    const mins = normalizeBackgroundAutoLockMinutes(
      this.state.settings.backgroundAutoLockMinutes,
    );
    if (mins <= 0 || this.isVaultLocked()) return;
    if (document.visibilityState !== "hidden") return;
    if (!this.sessionMainPassword) return;
    this.backgroundLockTimerId = window.setTimeout(() => {
      this.backgroundLockTimerId = null;
      void this.checkBackgroundAutoLockOnResume();
    }, mins * 60_000);
  }

  private async checkBackgroundAutoLockOnResume(): Promise<void> {
    const s = this.state.settings;
    const mins = normalizeBackgroundAutoLockMinutes(s.backgroundAutoLockMinutes);
    if (mins <= 0 || this.isVaultLocked() || this.vaultLockInProgress) return;
    if (!isBackgroundLockDue(s.lastBackgroundAt, Date.now(), mins)) {
      if (document.visibilityState === "visible" && s.lastBackgroundAt) {
        s.lastBackgroundAt = 0;
        await this.savePluginState();
      }
      return;
    }
    if (this.sessionMainPassword) {
      await this.lockVaultNow(this.sessionMainPassword, {
        showProgressModal: false,
        openMasterPageAfter: true,
      });
      new Notice(`Vault auto-locked and encrypted after ${mins} minute(s) in the background.`);
      return;
    }
    s.vaultLocked = true;
    s.lastBackgroundAt = 0;
    await this.savePluginState();
    this.refreshLockedViews();
    this.updateStatusBar(this.syncEngine.getStatus());
    this.openMasterPasswordPage({ showModeStep: false });
  }

  openMasterPasswordPage(opts?: { showModeStep?: boolean; requirePassword?: boolean }): void {
    const hasVerifier =
      Boolean(this.state.settings.bootGateHeader) ||
      Object.values(this.lockManager.getScopes()).some((s) => s.scopeType === "vault");
    const requirePassword = opts?.requirePassword ?? (hasVerifier || this.isVaultLocked());
    const showModeStep = opts?.showModeStep ?? false;

    this.bootGate?.destroy();
    this.bootGate = new BootGateOverlay({
      getHeader: () => this.state.settings.bootGateHeader,
      getLockoutState: () => ({
        failedAttempts: this.state.settings.bootFailedAttempts ?? 0,
        lockoutUntil: this.state.settings.bootLockoutUntil ?? 0,
      }),
      saveLockoutState: async (next) => {
        this.state.settings.bootFailedAttempts = next.failedAttempts;
        this.state.settings.bootLockoutUntil = next.lockoutUntil;
        await this.savePluginState();
      },
      onVerifyAndUnlock: (pw, onProgress) => this.unlockVaultWithPassword(pw, onProgress),
      onComplete: ({ password, mode }) => {
        this.bootGate = null;
        if (password) {
          this.sessionMainPassword = password;
        }
        this.applyStartupMode(mode);
      },
      onClose: () => {
        this.bootGate = null;
        this.refreshDashboards();
        this.explorerMask?.update();
        if (this.isVaultLocked()) {
          new Notice("Vault is still locked. Tap Unlock on Home to open the master password page.");
        }
      },
    });
    this.bootGate.show({ requirePassword, showModeStep });
  }

  private launchStartupOverlay(): void {
    const vaultLocked = this.isVaultLocked();
    const requirePassword =
      vaultLocked ||
      (this.state.settings.encryptedBackup !== false &&
        Boolean(this.state.settings.bootGateHeader));
    const showModeStep = this.state.settings.promptStartupMode;
    if (!requirePassword && !showModeStep) {
      this.applyStartupMode("edit");
      return;
    }
    this.openMasterPasswordPage({ requirePassword, showModeStep });
  }

  override onunload(): void {
    this.clearBackgroundAutoLockTimer();
    this.bootGate?.destroy();
    this.bootGate = null;
    this.stopAutoDriveTimer();
    this.uninstallOpenFileGuard();
    this.explorerMask.detach();
    this.editorBridge.disable();
    document.body.classList.remove("astralsync-readonly");
    this.sessionMainPassword = "";
    this.lockManager.lockAll();
    this.syncEngine.clearSyncKey();
    void this.markSessionLockState(false);
  }

  getSyncProgress(): { active: boolean; percent: number; step: string } {
    return this.syncProgress;
  }

  private setProgress(active: boolean, percent: number, step: string): void {
    this.syncProgress = { active, percent, step };
    this.refreshDashboards();
    this.explorerMask?.update();
  }

  private getCompactStatusText(): string {
    const status = this.syncEngine?.getStatus() ?? "local-only";
    const pendingCount = this.state.pending.pendingLocalChanges.length;
    const conflictCount = this.state.pending.queuedConflicts.length;
    if (this.syncProgress.active) {
      return `Syncing ${this.syncProgress.percent}%`;
    }
    if (status === "synced") return "Synced";
    if (status === "conflict") return `Conflict (${conflictCount})`;
    if (status === "pending") return `Not synced (${pendingCount})`;
    if (status === "read-only") return "Read-only";
    if (status === "error") return "Sync error";
    return "Local only";
  }

  private static readonly SECRET_GITHUB_TOKEN = "astralsync-github-token";
  private static readonly SECRET_GITHUB_REFRESH = "astralsync-github-refresh-token";

  private readSecret(id: string): string {
    try {
      return this.app.secretStorage?.getSecret(id) ?? "";
    } catch {
      return "";
    }
  }

  private writeSecret(id: string, value: string): void {
    const secrets = this.app.secretStorage as
      | (typeof this.app.secretStorage & { deleteSecret?: (key: string) => void })
      | undefined;
    if (!secrets) return;
    try {
      if (value) {
        secrets.setSecret(id, value);
      } else if (typeof secrets.deleteSecret === "function") {
        secrets.deleteSecret(id);
      } else {
        secrets.setSecret(id, "");
      }
    } catch (err) {
      if (value) {
        new Notice(
          `Could not store secret in Obsidian Keychain: ${err instanceof Error ? err.message : String(err)}`,
          6000,
        );
      }
    }
  }

  async loadPluginState(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PersistedPluginState> | null;
    const def = createDefaultState(await randomUuid());
    if (!raw) {
      this.state = def;
    } else {
      this.state = {
        ...def,
        ...raw,
        settings: {
          ...def.settings,
          ...(raw.settings ?? {}),
          device: {
            ...def.settings.device,
            ...(raw.settings?.device ?? {}),
          },
          kdf: {
            ...def.settings.kdf,
            ...(raw.settings?.kdf ?? {}),
          },
          github: {
            ...def.settings.github,
            ...(raw.settings?.github ?? {}),
          },
          gdrive: {
            ...def.settings.gdrive,
            ...(raw.settings?.gdrive ?? {}),
          },
        },
        pending: {
          ...def.pending,
          ...(raw.pending ?? {}),
        },
      };
    }

    // Migrate any plaintext GitHub credentials out of data.json into Obsidian's encrypted SecretStorage.
    let migrated = false;
    const gh = this.state.settings.github;
    if (gh.token) {
      this.writeSecret(AstralSyncPlugin.SECRET_GITHUB_TOKEN, gh.token);
      migrated = true;
    } else {
      gh.token = this.readSecret(AstralSyncPlugin.SECRET_GITHUB_TOKEN);
    }
    if (gh.refreshToken) {
      this.writeSecret(AstralSyncPlugin.SECRET_GITHUB_REFRESH, gh.refreshToken);
      migrated = true;
    } else {
      gh.refreshToken = this.readSecret(AstralSyncPlugin.SECRET_GITHUB_REFRESH);
    }
    if (migrated) {
      await this.savePluginState();
    }
  }

  async savePluginState(): Promise<void> {
    this.state.locks = this.lockManager.getScopes();
    this.state.deletedScopeIds = this.lockManager.getDeletedScopeIds();
    const gh = this.state.settings.github;
    this.writeSecret(AstralSyncPlugin.SECRET_GITHUB_TOKEN, gh.token);
    this.writeSecret(AstralSyncPlugin.SECRET_GITHUB_REFRESH, gh.refreshToken);
    // Never write plaintext GitHub tokens into data.json.
    const sanitized: PersistedPluginState = {
      ...this.state,
      settings: {
        ...this.state.settings,
        github: {
          ...gh,
          token: "",
          refreshToken: "",
        },
      },
    };
    await this.saveData(sanitized);
  }

  private async markSessionLockState(unlocked: boolean): Promise<void> {
    this.state.sessionActiveUnlocked = unlocked;
    this.state.sessionUnlockedAt = unlocked ? new Date().toISOString() : null;
    await this.savePluginState();
  }

  private makeProvider(kind: "github" | "gdrive" | "none"): SyncProvider | null {
    if (kind === "github") {
      return new GitHubSyncProvider(
        () => this.state.settings.github,
        this.httpClient,
        undefined,
        () => this.savePluginState(),
      );
    }
    if (kind === "gdrive") {
      return new GoogleDriveSyncProvider(
        () => this.state.settings.gdrive,
        () => this.savePluginState(),
        this.httpClient,
      );
    }
    return null;
  }

  rebuildProviders(): void {
    const primary = this.makeProvider(this.state.settings.primaryProvider);
    const secondary = this.makeProvider(this.state.settings.secondaryProvider);
    this.syncEngine.setProviders(primary, secondary);
    this.explorerMask?.update();
  }

  refreshExplorerMask(): void {
    this.explorerMask?.update();
  }

  openSetupWizard(): void {
    this.closeSettingsIfOpen();
    new SetupWizardModal(this.app, {
      http: this.httpClient,
      initialProvider: this.state.settings.primaryProvider,
      deviceName: this.state.settings.device.deviceName,
      github: {
        authMethod: this.state.settings.github.authMethod,
        clientId: this.state.settings.github.clientId,
        owner: this.state.settings.github.owner,
        repo: this.state.settings.github.repo,
        branch: this.state.settings.github.branch || "main",
        token: this.state.settings.github.token,
      },
      gdrive: {
        clientId: this.state.settings.gdrive.clientId,
      },
      onFinish: async (res, onProgress) => {
        const s = this.state.settings;
        s.device.deviceName = res.deviceName;
        s.primaryProvider = res.provider;
        s.useSamePasswordForLocks = res.useSamePasswordForLocks;
        s.vaultLocked = false;
        s.lastBackgroundAt = 0;
        s.github = {
          ...s.github,
          authMethod: res.github.authMethod,
          clientId: res.github.clientId,
          owner: res.github.owner,
          repo: res.github.repo,
          branch: res.github.branch || "main",
          token: res.github.token,
          refreshToken: res.github.refreshToken ?? s.github.refreshToken,
          tokenExpiresAt: res.github.tokenExpiresAt ?? s.github.tokenExpiresAt,
          connectedUser: res.github.connectedUser ?? s.github.connectedUser,
          keepLastNCommits: res.keepLastNCommits,
        };
        if (res.gdriveClientId) {
          s.gdrive.clientId = res.gdriveClientId;
        }
        s.encryptedBackup = res.encryptedBackup;
        this.rebuildProviders();
        this.sessionMainPassword = res.encryptedBackup ? res.mainPassword : "";
        if (res.encryptedBackup && res.mainPassword) {
          onProgress(15, "Deriving master key (Argon2id)...");
          this.state.settings.bootGateHeader = await createBootGateHeader(
            res.mainPassword,
            s.kdf.opsLimit,
            s.kdf.memLimit,
          );
          if (res.provider === "github") {
            onProgress(30, "Initializing sync encryption key...");
            await this.syncEngine.initializeOrUnlockSyncKey(res.mainPassword);
            if (!res.remoteExists) {
              try {
                await this.syncEngine.pushLocal({
                  manual: true,
                  ignoreCooldown: true,
                  onProgress: (pct, step) =>
                    onProgress(35 + Math.round(pct * 0.6), step),
                });
              } catch (err) {
                new Notice(
                  `Repo connected. Tap Push when ready (${err instanceof Error ? err.message : String(err)}).`,
                  6000,
                );
              }
            } else {
              onProgress(90, "Sync key unlocked.");
            }
          } else {
            onProgress(85, "Encryption configured.");
          }
        } else {
          this.state.settings.bootGateHeader = null;
          this.syncEngine.clearSyncKey();
          if (res.provider === "github" && !res.remoteExists) {
            onProgress(30, "Initializing repository...");
            try {
              await this.syncEngine.pushLocal({
                manual: true,
                ignoreCooldown: true,
                onProgress: (pct, step) =>
                  onProgress(30 + Math.round(pct * 0.65), step),
              });
            } catch (err) {
              new Notice(
                `Repo connected. Tap Push when ready (${err instanceof Error ? err.message : String(err)}).`,
                6000,
              );
            }
          }
        }

        s.setupCompleted = true;
        await this.savePluginState();
        onProgress(100, "Setup complete.");
        this.explorerMask.update();
        await this.openDashboard();
        new Notice(
          res.provider === "github"
            ? "Setup complete."
            : res.provider === "gdrive"
              ? "Setup complete. Finish Google sign-in in Settings."
              : "Setup complete (local only).",
        );
      },
    }).open();
  }

  private async enforceReadOnlyViews(): Promise<void> {
    const isRO = this.syncEngine.getStartupMode() === "read-only";
    document.body.classList.toggle("astralsync-readonly", isRO);
    if (!isRO) return;
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const viewState = leaf.getViewState();
      const inner = viewState.state;
      if (inner && (inner as { mode?: string }).mode !== "preview") {
        await leaf.setViewState({
          ...viewState,
          state: { ...inner, mode: "preview" },
        });
      }
    }
  }

  private applyStartupMode(mode: StartupMode): void {
    this.syncEngine.setStartupMode(mode);
    void this.enforceReadOnlyViews();
    void this.openDashboard();
    if (mode === "read-only") {
      this.stopAutoDriveTimer();
      new Notice("Read-only mode active.");
      return;
    }
    if (mode === "pull") {
      this.stopAutoDriveTimer();
      void this.pullAndShowDifferences();
      return;
    }
    this.restartAutoDriveTimer();
  }

  setStartupModeFromUi(mode: StartupMode): void {
    this.syncEngine.setStartupMode(mode);
    void this.enforceReadOnlyViews();
    if (mode === "read-only") {
      this.stopAutoDriveTimer();
      new Notice("Read-only mode.");
    } else if (mode === "pull") {
      this.stopAutoDriveTimer();
      void this.pullAndShowDifferences();
    } else {
      this.restartAutoDriveTimer();
      new Notice("Edit mode.");
    }
    this.refreshDashboards();
    this.explorerMask?.update();
  }

  restartAutoDriveTimer(): void {
    this.stopAutoDriveTimer();
    if (
      this.syncEngine.getStartupMode() !== "edit" ||
      this.state.settings.primaryProvider !== "gdrive" ||
      this.state.settings.paused
    ) {
      return;
    }
    const ms = Math.max(10, this.state.settings.gdrive.pollIntervalSeconds || 15) * 1000;
    this.driveTimerId = window.setInterval(() => {
      if (!this.syncEngine.hasSyncKey() || this.state.settings.paused) return;
      void this.syncEngine.runAutoDrivePullStep().catch((err) => {
        new Notice(`Drive sync error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, ms);
    this.registerInterval(this.driveTimerId);
  }

  private stopAutoDriveTimer(): void {
    if (this.driveTimerId !== null) {
      window.clearInterval(this.driveTimerId);
      this.driveTimerId = null;
    }
  }

  private updateStatusBar(status: SyncStatus, message?: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.empty();
      const badge = this.statusBarEl.createSpan({
        cls: `astralsync-badge astralsync-badge-${status}`,
        text: `AstralSync: ${this.getCompactStatusText()}`,
      });
      if (message) badge.setAttribute("aria-label", message);
    }
    this.refreshDashboards();
    this.explorerMask?.update();
  }

  private refreshDashboards(): void {
    const leaves = this.app.workspace.getLeavesOfType(ASTRAL_DASHBOARD_VIEW_TYPE);
    for (const leaf of leaves) {
      if (leaf.view instanceof AstralDashboardView) {
        void leaf.view.refresh();
      }
    }
  }

  private closeSettingsIfOpen(): void {
    const appWithSetting = this.app as unknown as {
      setting?: { close?: () => void };
    };
    try {
      appWithSetting.setting?.close?.();
    } catch {
      // ignore
    }
  }

  getConfigDir(): string {
    return this.app.vault.configDir;
  }

  async openDashboard(): Promise<void> {
    // Always close Settings modal first so the dashboard actually comes to the front on mobile!
    this.closeSettingsIfOpen();
    await new Promise((r) => window.setTimeout(r, 30));
    const existing = this.app.workspace.getLeavesOfType(ASTRAL_DASHBOARD_VIEW_TYPE);
    if (existing.length > 0) {
      this.app.workspace.setActiveLeaf(existing[0], { focus: true });
      if (existing[0].view instanceof AstralDashboardView) {
        await existing[0].view.refresh();
      }
      return;
    }
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({
      type: ASTRAL_DASHBOARD_VIEW_TYPE,
      active: true,
    });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  openSettingsTab(): void {
    const appWithSetting = this.app as unknown as {
      setting?: { open: () => void; openTabById: (id: string) => void };
    };
    appWithSetting.setting?.open();
    appWithSetting.setting?.openTabById("astralsync");
  }

  openWarningsModal(): void {
    new WarningsModal(this.app).open();
  }

  openGuideModal(): void {
    new GuideModal(this.app).open();
  }

  getTargetNoteForLock(): string {
    return this.app.workspace.getActiveFile()?.path ?? this.lastActiveFilePath;
  }

  listVaultFolders(): string[] {
    const out: string[] = [];
    const cfg = this.getConfigDir();
    for (const item of this.app.vault.getAllLoadedFiles()) {
      if (item instanceof TFolder && item.path && item.path !== "/") {
        if (!shouldIgnoreVaultPath(item.path, cfg)) {
          out.push(item.path);
        }
      }
    }
    return out.sort();
  }

  openNotePickerForLock(files: string[]): void {
    new NotePickerModal(this.app, files, (picked) => {
      void this.lockTarget("note", picked);
    }).open();
  }

  private async reloadOpenViewsForPath(targetPath?: string): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const fp = (leaf.view as { file?: TFile }).file?.path;
      if (!fp) continue;
      if (!targetPath || fp === targetPath || fp.startsWith(`${targetPath}/`)) {
        const anyLeaf = leaf as unknown as { rebuildView?: () => Promise<void> };
        if (typeof anyLeaf.rebuildView === "function") {
          await anyLeaf.rebuildView();
        }
      }
    }
  }

  refreshLockedViews(): void {
    this.detachAllLockedMarkdownViews();
    this.explorerMask.update();
    this.refreshDashboards();
  }

  private installOpenFileGuard(): void {
    if (this.origOpenFile) return;
    const proto = WorkspaceLeaf.prototype as unknown as {
      openFile: (file: TFile, openState?: OpenViewState) => Promise<void>;
    };
    const orig = proto.openFile;
    this.origOpenFile = orig;
    proto.openFile = createGuardedOpenFile(orig, {
      isBootLocked: () => Boolean(this.bootGate?.isLocked()),
      findLockedBlockingScope: (p) => this.lockManager.findLockedBlockingScope(p),
      isUnlockInFlight: () => this.unlockPromptInFlight,
      setUnlockInFlight: (val) => {
        this.unlockPromptInFlight = val;
      },
      unlockScopeAndRefresh: (scope, targetFilePath, opts) =>
        this.unlockScopeAndRefresh(scope, targetFilePath, opts),
    });
  }

  private uninstallOpenFileGuard(): void {
    if (!this.origOpenFile) return;
    const proto = WorkspaceLeaf.prototype as unknown as {
      openFile: (file: TFile, openState?: OpenViewState) => Promise<void>;
    };
    proto.openFile = this.origOpenFile;
    this.origOpenFile = null;
  }

  private detachOpenViewsForScope(scope: LockScopeRecord): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const fp = (leaf.view as { file?: TFile }).file?.path;
      if (!fp) return;
      if (isPathWithinScope(fp, scope)) {
        leaf.detach();
      }
    });
  }

  private detachAllLockedMarkdownViews(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const fp = (leaf.view as { file?: TFile }).file?.path;
      if (!fp) return;
      if (this.lockManager.findLockedBlockingScope(fp)) {
        leaf.detach();
      }
    });
  }

  private collapseMobileLeftSidebar(): void {
    if (!Platform.isMobile) return;
    const left = this.app.workspace.leftSplit as
      | { collapse?: () => void; collapsed?: boolean }
      | null;
    if (left && !left.collapsed) {
      try {
        left.collapse?.();
      } catch {
        // ignore
      }
    }
  }

  private async unlockScopeAndRefresh(
    scope: LockScopeRecord,
    targetFilePath?: string,
    opts?: { manageInFlight?: boolean },
  ): Promise<boolean> {
    const manageInFlight = opts?.manageInFlight !== false;
    if (manageInFlight) {
      if (this.unlockPromptInFlight) return false;
      this.unlockPromptInFlight = true;
    }
    try {
      const label =
        scope.scopeType === "vault"
          ? "vault"
          : scope.scopeType === "folder"
            ? "folder"
            : "note";
      this.collapseMobileLeftSidebar();
      if (Platform.isMobile) {
        await new Promise((r) => window.setTimeout(r, 40));
      }
      const ok = await this.promptUnlockScope(scope.scopeId, label);
      if (ok) {
        this.explorerMask.update();
        if (targetFilePath) {
          const af = this.app.vault.getAbstractFileByPath(targetFilePath);
          if (af instanceof TFile) {
            this.collapseMobileLeftSidebar();
            await this.app.workspace.getLeaf(false).openFile(af);
            return true;
          }
        }
        await this.reloadOpenViewsForPath(
          scope.scopeType === "vault" ? undefined : scope.targetPath,
        );
      }
      return ok;
    } finally {
      if (manageInFlight) {
        this.unlockPromptInFlight = false;
      }
    }
  }

  async promptUnlockScope(scopeId: string, label: string): Promise<boolean> {
    this.collapseMobileLeftSidebar();
    const pw = await this.askPassword({
      title: `Unlock ${label}`,
      subtitle: "Decrypts temporarily in memory only. Closing Obsidian locks everything again.",
      delayHintMs: this.lockManager.getWrongPasswordDelayMs(scopeId),
    });
    if (!pw) return false;
    try {
      await this.lockManager.unlockScope(scopeId, pw);
      if (this.state.settings.useSamePasswordForLocks && !this.sessionMainPassword) {
        this.sessionMainPassword = pw;
      }
      await this.markSessionLockState(true);
      this.updateStatusBar(this.syncEngine.getStatus());
      new Notice(`Unlocked ${label}.`);
      return true;
    } catch (err) {
      new Notice(`Unlock failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async removeLockScopeWithBackup(scopeId: string): Promise<void> {
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Read-only mode disables changes.");
      return;
    }
    const scope = this.lockManager.getScope(scopeId);
    if (!scope) return;
    const confirmed = await new Promise<boolean>((resolve) => {
      new ConfirmDestructiveModal(this.app, {
        title: "Remove lock (decrypt to normal files)",
        message:
          "Files encrypted under this lock will be decrypted back to normal readable files on disk. Encrypted backups are saved first.",
        onConfirm: resolve,
      }).open();
    });
    if (!confirmed) return;
    const allFiles = await this.storage.listVaultFiles();
    const cfg = this.getConfigDir();
    const matchingEncrypted: string[] = [];
    for (const filePath of allFiles) {
      if (shouldIgnoreVaultPath(filePath, cfg)) continue;
      const raw = await this.storage.readBytes(filePath);
      const det = detectLockStateFromBytes(filePath, raw);
      if (det.lockState === "locked" && det.scopeId === scopeId) {
        matchingEncrypted.push(filePath);
      }
    }

    if (matchingEncrypted.length > 0 && !this.lockManager.isScopeUnlocked(scopeId)) {
      const ok = await this.promptUnlockScope(scopeId, scope.scopeType);
      if (!ok) return;
    }

    let count = 0;
    for (const filePath of matchingEncrypted) {
      const raw = await this.storage.readBytes(filePath);
      await this.storage.backupFile(filePath, "pre-unlock-remove", raw);
      const dec = await this.lockManager.decryptFileBytesInMemory(filePath, raw);
      try {
        await this.storage.writeBytes(filePath, dec.plaintext);
        count++;
      } finally {
        zeroBytes(dec.plaintext);
      }
    }
    this.lockManager.removeScope(scopeId);
    await this.savePluginState();
    this.refreshLockedViews();
    this.updateStatusBar(this.syncEngine.getStatus());
    new Notice(
      count > 0
        ? `Removed lock from ${count} file(s). Backups saved.`
        : "Removed stale lock entry (no encrypted files left for it).",
    );
  }

  private registerCommands(): void {
    // Minimal everyday commands only.
    this.addCommand({
      id: "open-home",
      name: "Open home",
      callback: () => void this.openDashboard(),
    });
    this.addCommand({
      id: "push-or-sync",
      name: "Push / Sync",
      callback: () => void this.syncNowManual(),
    });
    this.addCommand({
      id: "pull",
      name: "Pull",
      callback: () => void this.pullAndShowDifferences(),
    });
    this.addCommand({
      id: "lock-note",
      name: "Lock note",
      callback: async () => {
        const active = this.getTargetNoteForLock();
        if (active) {
          await this.lockTarget("note", active);
        } else {
          const files = (await this.storage.listVaultFiles()).filter(
            (f) => !shouldIgnoreVaultPath(f, this.getConfigDir()),
          );
          this.openNotePickerForLock(files);
        }
      },
    });
    this.addCommand({
      id: "lock-vault",
      name: "Lock vault",
      callback: () => void this.lockVaultFromHome(),
    });
    this.addCommand({
      id: "unlock-vault",
      name: "Open master password / Unlock vault",
      callback: () => this.openMasterPasswordPage({ showModeStep: false }),
    });
    this.addCommand({
      id: "lock-all",
      name: "Lock all",
      callback: () => void this.lockAllNow(),
    });
    this.addCommand({
      id: "export",
      name: "Export backup",
      callback: () => void this.runEncryptedExport(),
    });
    this.addCommand({
      id: "pause-resume",
      name: "Pause / Resume",
      callback: async () => {
        this.state.settings.paused = !this.state.settings.paused;
        await this.savePluginState();
        this.restartAutoDriveTimer();
        new Notice(this.state.settings.paused ? "Paused." : "Resumed.");
      },
    });
  }

  async openCommitRecoveryPicker(): Promise<void> {
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Switch to Edit mode to browse remote commits.");
      return;
    }
    const provider = this.syncEngine.getPrimaryProvider();
    if (!provider || !provider.listCommits) {
      new Notice("Commit history picker is only available for GitHub.");
      return;
    }
    if (!(await this.ensureSyncKeyUnlocked())) return;
    try {
      const commits = await provider.listCommits(30);
      new CommitPickerModal(this.app, commits, (sha) => {
        void this.pullCommitAndReview(sha);
      }).open();
    } catch (err) {
      new Notice(`Failed to load commits: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async pullCommitAndReview(refSha: string): Promise<void> {
    this.setProgress(true, 10, `Loading ${refSha.slice(0, 7)}...`);
    try {
      const result = await this.syncEngine.checkRemoteAtRef(refSha, (pct, step) => {
        this.setProgress(true, pct, step);
      });
      this.setProgress(false, 100, result.hasDifferences ? "Review commit" : "Matches local");
      if (!result.hasDifferences || !result.remoteManifest) {
        new Notice("This commit matches your local files.");
        return;
      }
      this.openDiffModal(result.revisionCheck.message, result.diffRows, result.remoteManifest, refSha);
    } catch (err) {
      this.setProgress(false, 0, "");
      new Notice(`Commit load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private registerFileMenu(): void {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, abstractFile) => {
        if (abstractFile instanceof TFile) {
          const existingScope = this.lockManager.getEffectiveScopeForPath(abstractFile.path);
          if (existingScope && existingScope.scopeType === "note") {
            const isOpen = this.lockManager.isScopeUnlocked(existingScope.scopeId);
            menu.addItem((item) =>
              item
                .setTitle(isOpen ? "Lock note" : "Unlock note")
                .setIcon("lock")
                .onClick(() => {
                  if (isOpen) {
                    this.lockManager.lockScope(existingScope.scopeId);
                    this.refreshLockedViews();
                  } else {
                    void this.unlockScopeAndRefresh(existingScope);
                  }
                }),
            );
            menu.addItem((item) =>
              item
                .setTitle("Remove lock")
                .setIcon("unlock")
                .onClick(() => void this.removeLockScopeWithBackup(existingScope.scopeId)),
            );
          } else {
            menu.addItem((item) =>
              item
                .setTitle("Lock note")
                .setIcon("lock")
                .onClick(() => void this.lockTarget("note", abstractFile.path)),
            );
          }
        } else if (abstractFile instanceof TFolder) {
          const folderScope = Object.values(this.lockManager.getScopes()).find(
            (s) => s.scopeType === "folder" && s.targetPath === abstractFile.path,
          );
          if (folderScope) {
            const isOpen = this.lockManager.isScopeUnlocked(folderScope.scopeId);
            menu.addItem((item) =>
              item
                .setTitle(isOpen ? "Lock folder" : "Unlock folder")
                .setIcon("lock")
                .onClick(() => {
                  if (isOpen) {
                    this.lockManager.lockScope(folderScope.scopeId);
                    this.refreshLockedViews();
                  } else {
                    void this.unlockScopeAndRefresh(folderScope);
                  }
                }),
            );
            menu.addItem((item) =>
              item
                .setTitle("Remove folder lock")
                .setIcon("unlock")
                .onClick(() => void this.removeLockScopeWithBackup(folderScope.scopeId)),
            );
          } else {
            menu.addItem((item) =>
              item
                .setTitle("Lock folder")
                .setIcon("lock")
                .onClick(() => void this.lockTarget("folder", abstractFile.path)),
            );
          }
        }
      }),
    );
  }

  async lockAllNow(): Promise<void> {
    this.sessionMainPassword = "";
    this.lockManager.lockAll();
    this.syncEngine.clearSyncKey();
    await this.markSessionLockState(false);
    this.refreshLockedViews();
    this.updateStatusBar(this.syncEngine.getStatus());
    new Notice("All items locked.");
  }

  private async askPassword(opts: {
    title: string;
    subtitle: string;
    confirmMode?: boolean;
    delayHintMs?: number;
  }): Promise<string | null> {
    return new Promise((resolve) => {
      new PasswordPromptModal(this.app, { ...opts, onSubmit: resolve }).open();
    });
  }

  private async ensureSyncKeyUnlocked(): Promise<boolean> {
    if (this.state.settings.encryptedBackup === false) return true;
    if (this.syncEngine.hasSyncKey()) return true;
    const provider = this.syncEngine.getPrimaryProvider();
    if (!provider || !provider.isConfigured()) {
      new Notice("Connect GitHub or Google Drive first.");
      this.openSetupWizard();
      return false;
    }

    let remoteExists = false;
    try {
      const header = await provider.readVaultHeader();
      remoteExists = Boolean(header);
    } catch (err) {
      new Notice(
        `Could not reach ${provider.displayName}: ${err instanceof Error ? err.message : String(err)}`,
        7000,
      );
      return false;
    }

    // Try session main password first if already entered this session
    if (this.sessionMainPassword && this.state.settings.useSamePasswordForLocks) {
      try {
        await this.syncEngine.initializeOrUnlockSyncKey(this.sessionMainPassword);
        return true;
      } catch {
        // fall through to prompt
      }
    }

    const pw = await this.askPassword(
      remoteExists
        ? {
            title: "Enter main password",
            subtitle: "Enter your AstralSync password to decrypt sync metadata and uploads.",
            confirmMode: false,
          }
        : {
            title: "Create main password",
            subtitle: "Encrypts all cloud uploads (and default note/folder locks). Save it safely.",
            confirmMode: true,
          },
    );
    if (!pw) return false;
    try {
      await this.syncEngine.initializeOrUnlockSyncKey(pw);
      if (this.state.settings.useSamePasswordForLocks) {
        this.sessionMainPassword = pw;
      }
      return true;
    } catch (err) {
      new Notice(`Password failed: ${err instanceof Error ? err.message : String(err)}`, 7000);
      return false;
    }
  }

  async lockVaultFromHome(): Promise<void> {
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Read-only mode disables locking changes.");
      return;
    }
    if (this.vaultLockInProgress) return;

    let pw = this.sessionMainPassword;
    if (!pw) {
      if (this.state.settings.bootGateHeader) {
        const entered = await this.askPassword({
          title: "Lock vault",
          subtitle: "Enter your master password to encrypt all files and lock the vault.",
          confirmMode: false,
        });
        if (!entered) return;
        const ok = await verifyBootGatePassword(this.state.settings.bootGateHeader, entered);
        if (!ok) {
          new Notice("Wrong master password.");
          return;
        }
        pw = entered;
      } else {
        const created = await this.askPassword({
          title: "Lock vault",
          subtitle: "Set a master password to encrypt all files and lock the vault.",
          confirmMode: true,
        });
        if (!created) return;
        pw = created;
      }
    }

    await this.lockVaultNow(pw, { showProgressModal: true, openMasterPageAfter: true });
  }

  async lockVaultNow(
    password: string,
    opts?: { showProgressModal?: boolean; openMasterPageAfter?: boolean },
  ): Promise<void> {
    if (this.vaultLockInProgress) return;
    this.vaultLockInProgress = true;
    this.clearBackgroundAutoLockTimer();

    const modal = opts?.showProgressModal ? new ProgressModal(this.app, "Locking vault") : null;
    modal?.open();
    const report = (pct: number, step: string) => {
      modal?.update(pct, step);
      this.setProgress(true, pct, step);
    };

    try {
      report(5, "Preparing vault lock...");
      if (!this.state.settings.bootGateHeader) {
        report(10, "Deriving master key (Argon2id)...");
        this.state.settings.bootGateHeader = await createBootGateHeader(
          password,
          this.state.settings.kdf.opsLimit,
          this.state.settings.kdf.memLimit,
        );
      }

      let vaultScope = Object.values(this.lockManager.getScopes()).find(
        (s) => s.scopeType === "vault",
      );
      if (vaultScope) {
        if (!this.lockManager.isScopeUnlocked(vaultScope.scopeId)) {
          report(14, "Unlocking vault scope key...");
          try {
            await this.lockManager.unlockScope(vaultScope.scopeId, password);
          } catch {
            vaultScope = undefined;
          }
        }
      }
      if (!vaultScope) {
        report(14, "Creating vault key (Argon2id)...");
        vaultScope = await this.lockManager.createLockScope({
          scopeType: "vault",
          targetPath: "",
          password,
          opsLimit: this.state.settings.kdf.opsLimit,
          memLimit: this.state.settings.kdf.memLimit,
        });
      }

      this.state.sessionDirtyWriteInProgress = true;
      await this.savePluginState();

      const cfg = this.getConfigDir();
      const targetFiles = (await this.storage.listVaultFiles()).filter(
        (f) => !shouldIgnoreVaultPath(f, cfg),
      );
      const total = Math.max(1, targetFiles.length);
      let encryptedCount = 0;
      const skippedLarge: string[] = [];
      const failedFiles: string[] = [];

      for (let i = 0; i < targetFiles.length; i++) {
        const filePath = targetFiles[i];
        const pct = 18 + Math.round(((i + 1) / total) * 74);
        report(pct, `Encrypting ${i + 1}/${targetFiles.length}...`);

        const abstract = this.app.vault.getAbstractFileByPath(filePath);
        if (abstract instanceof TFile && abstract.stat.size > MAX_SAFE_ENCRYPT_BYTES) {
          skippedLarge.push(filePath);
          continue;
        }
        const raw = await this.storage.readBytes(filePath);
        if (raw.byteLength > MAX_SAFE_ENCRYPT_BYTES) {
          skippedLarge.push(filePath);
          continue;
        }
        const det = detectLockStateFromBytes(filePath, raw);
        if (det.lockState === "locked") {
          continue; // Already encrypted (either vault scope or custom note/folder lock)
        }
        try {
          const encrypted = await this.lockManager.encryptFileBytesForScope(
            filePath,
            raw,
            vaultScope.scopeId,
          );
          // Safety self-check: verify ciphertext decrypts identically in memory before replacing disk!
          const check = await this.lockManager.decryptFileBytesInMemory(filePath, encrypted);
          try {
            if (!bytesEqual(check.plaintext, raw)) {
              throw new Error(`Encryption self-check failed for "${filePath}".`);
            }
          } finally {
            zeroBytes(check.plaintext);
          }
          await this.storage.writeBytes(filePath, encrypted);
          encryptedCount++;
        } catch (err) {
          failedFiles.push(
            `${filePath} (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      report(96, "Locking keys and closing tabs...");
      this.state.sessionDirtyWriteInProgress = false;
      this.sessionMainPassword = "";
      this.lockManager.lockAll();
      this.syncEngine.clearSyncKey();
      this.state.settings.vaultLocked = true;
      this.state.settings.lastBackgroundAt = 0;
      this.state.sessionActiveUnlocked = false;
      this.state.sessionUnlockedAt = null;
      this.detachAllLockedMarkdownViews();
      await this.savePluginState();
      this.refreshLockedViews();
      this.updateStatusBar(this.syncEngine.getStatus());
      report(100, "Vault locked");

      const notes = [`Vault locked (${encryptedCount} file(s) encrypted).`];
      if (skippedLarge.length > 0) {
        notes.push(`Skipped ${skippedLarge.length} file(s) over 15 MiB (kept unencrypted).`);
      }
      if (failedFiles.length > 0) {
        notes.push(`Failed ${failedFiles.length}: ${failedFiles[0]}`);
      }
      new Notice(notes.join(" "), skippedLarge.length > 0 || failedFiles.length > 0 ? 8000 : 4000);
    } finally {
      this.state.sessionDirtyWriteInProgress = false;
      this.vaultLockInProgress = false;
      modal?.finish();
      this.setProgress(false, 0, "");
    }

    if (opts?.openMasterPageAfter) {
      this.openMasterPasswordPage({ showModeStep: false });
    }
  }

  async unlockVaultWithPassword(
    password: string,
    onProgress: (pct: number, step: string) => void,
  ): Promise<BootGateUnlockResult> {
    const header = this.state.settings.bootGateHeader;
    const vaultScopes = Object.values(this.lockManager.getScopes()).filter(
      (s) => s.scopeType === "vault",
    );

    let verified = false;
    if (header) {
      onProgress(8, "Verifying master password (Argon2id)...");
      verified = await verifyBootGatePassword(header, password);
    }

    const unlockedVaultScopeIds = new Set<string>();
    for (const vs of vaultScopes) {
      if (this.lockManager.isScopeUnlocked(vs.scopeId)) {
        unlockedVaultScopeIds.add(vs.scopeId);
        verified = true;
        continue;
      }
      try {
        await this.lockManager.unlockScope(vs.scopeId, password);
        unlockedVaultScopeIds.add(vs.scopeId);
        verified = true;
      } catch {
        // leave locked if password doesn't match this scope
      }
    }

    if (!header && vaultScopes.length === 0) {
      verified = true;
    }
    if (!verified) {
      return { ok: false, error: "Wrong password." };
    }

    onProgress(18, "Scanning encrypted vault files...");
    const cfg = this.getConfigDir();
    const allFiles = (await this.storage.listVaultFiles()).filter(
      (f) => !shouldIgnoreVaultPath(f, cfg),
    );
    const matching: Array<{ path: string; scopeId: string }> = [];
    for (const filePath of allFiles) {
      const abstract = this.app.vault.getAbstractFileByPath(filePath);
      if (abstract instanceof TFile && abstract.stat.size > MAX_SAFE_ENCRYPT_BYTES + 2 * 1024 * 1024) {
        continue;
      }
      const raw = await this.storage.readBytes(filePath);
      const det = detectLockStateFromBytes(filePath, raw);
      if (det.lockState === "locked" && det.scopeId && unlockedVaultScopeIds.has(det.scopeId)) {
        matching.push({ path: filePath, scopeId: det.scopeId });
      }
    }

    const failedByScope = new Set<string>();
    const total = Math.max(1, matching.length);
    for (let i = 0; i < matching.length; i++) {
      const item = matching[i];
      const pct = 22 + Math.round(((i + 1) / total) * 70);
      onProgress(pct, `Decrypting ${i + 1}/${matching.length}...`);
      try {
        const raw = await this.storage.readBytes(item.path);
        const dec = await this.lockManager.decryptFileBytesInMemory(item.path, raw);
        try {
          await this.storage.writeBytes(item.path, dec.plaintext);
        } finally {
          zeroBytes(dec.plaintext);
        }
      } catch {
        failedByScope.add(item.scopeId);
      }
    }

    // Remove vault scopes whose encrypted files have all been decrypted back to normal files.
    for (const scopeId of unlockedVaultScopeIds) {
      if (!failedByScope.has(scopeId)) {
        this.lockManager.removeScope(scopeId);
      }
    }

    this.sessionMainPassword = password;
    this.state.settings.vaultLocked = failedByScope.size > 0;
    this.state.settings.lastBackgroundAt = 0;
    await this.markSessionLockState(false);

    onProgress(95, "Unlocking sync key...");
    if (this.state.settings.encryptedBackup !== false) {
      void this.syncEngine.initializeOrUnlockSyncKey(password).catch(() => undefined);
    }

    this.refreshLockedViews();
    this.updateStatusBar(this.syncEngine.getStatus());
    onProgress(100, "Unlocked");

    if (failedByScope.size > 0) {
      new Notice("Some vault files could not be decrypted. Check backup and password.", 7000);
    } else if (matching.length > 0) {
      new Notice(`Vault unlocked (${matching.length} file(s) decrypted).`);
    }
    return { ok: true };
  }

  async lockTarget(scopeType: "vault" | "folder" | "note", targetPath: string): Promise<void> {
    if (scopeType === "vault") {
      await this.lockVaultFromHome();
      return;
    }
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Read-only mode disables locking changes.");
      return;
    }
    const label =
      scopeType === "folder"
        ? `folder "${targetPath}"`
        : `file "${targetPath}"`;

    const canUseMain =
      this.state.settings.useSamePasswordForLocks && this.sessionMainPassword.length > 0;

    let pw: string | null = null;
    if (this.state.settings.useSamePasswordForLocks) {
      const choice = await new Promise<{ useMain: boolean; password: string } | null>((resolve) => {
        new LockPasswordModal(this.app, {
          title: `Lock ${label}`,
          subtitle: canUseMain
            ? "Reuse your main password or set a custom password just for this item."
            : "Set a password to lock this item on disk.",
          canUseMain,
          onSubmit: resolve,
        }).open();
      });
      if (!choice) return;
      pw = choice.useMain ? this.sessionMainPassword : choice.password;
    } else {
      pw = await this.askPassword({
        title: `Lock ${label}`,
        subtitle: "Items inside a folder/vault with their own lock keep their separate password.",
        confirmMode: true,
      });
    }
    if (!pw) return;

    const scope = await this.lockManager.createLockScope({
      scopeType,
      targetPath,
      password: pw,
      opsLimit: this.state.settings.kdf.opsLimit,
      memLimit: this.state.settings.kdf.memLimit,
    });

    this.state.sessionDirtyWriteInProgress = true;
    await this.savePluginState();
    const allFiles = await this.storage.listVaultFiles();
    const cfg = this.getConfigDir();
    let encryptedCount = 0;
    const skippedLarge: string[] = [];
    const failedFiles: string[] = [];
    try {
      for (const filePath of allFiles) {
        if (shouldIgnoreVaultPath(filePath, cfg)) continue;
        if (!isPathWithinScope(filePath, scope)) continue;
        const abstract = this.app.vault.getAbstractFileByPath(filePath);
        if (abstract instanceof TFile && abstract.stat.size > MAX_SAFE_ENCRYPT_BYTES) {
          skippedLarge.push(filePath);
          continue;
        }
        const raw = await this.storage.readBytes(filePath);
        if (raw.byteLength > MAX_SAFE_ENCRYPT_BYTES) {
          skippedLarge.push(filePath);
          continue;
        }
        const det = detectLockStateFromBytes(filePath, raw);
        if (det.lockState === "locked" && det.scopeId !== scope.scopeId) {
          continue;
        }
        if (!this.lockManager.shouldFileInheritScope(filePath, scope.scopeId)) {
          continue;
        }
        try {
          await this.storage.backupFile(filePath, "pre-lock", raw);
          const encrypted = await this.lockManager.encryptFileBytesForScope(
            filePath,
            raw,
            scope.scopeId,
          );
          // Safety self-check: verify ciphertext decrypts back identically before overwriting disk!
          const check = await this.lockManager.decryptFileBytesInMemory(filePath, encrypted);
          try {
            if (!bytesEqual(check.plaintext, raw)) {
              throw new Error(`Encryption self-check failed for "${filePath}". Original file untouched.`);
            }
          } finally {
            zeroBytes(check.plaintext);
          }
          await this.storage.writeBytes(filePath, encrypted);
          encryptedCount++;
        } catch (err) {
          failedFiles.push(
            `${filePath} (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
    } finally {
      this.state.sessionDirtyWriteInProgress = false;
    }

    // Immediately lock the scope, close any open tabs inside it, and mask File Explorer!
    this.lockManager.lockScope(scope.scopeId);
    this.detachOpenViewsForScope(scope);
    await this.savePluginState();
    this.refreshLockedViews();
    this.updateStatusBar(this.syncEngine.getStatus());
    const notes: string[] = [`Locked ${encryptedCount} file(s) under ${label}.`];
    if (skippedLarge.length > 0) {
      notes.push(`Skipped ${skippedLarge.length} file(s) over 15 MiB (kept unencrypted).`);
    }
    if (failedFiles.length > 0) {
      notes.push(`Failed ${failedFiles.length}: ${failedFiles[0]}`);
    }
    new Notice(notes.join(" "), skippedLarge.length > 0 || failedFiles.length > 0 ? 8000 : 4000);
  }

  async promptUnlockFile(logicalPath: string): Promise<boolean> {
    this.collapseMobileLeftSidebar();
    const raw = await this.storage.readBytes(logicalPath);
    const det = detectLockStateFromBytes(logicalPath, raw);
    if (det.lockState !== "locked" || !det.scopeId) return true;
    const pw = await this.askPassword({
      title: "Unlock locked note",
      subtitle: "Decrypts in memory inside Obsidian. Closing the app locks everything again.",
      delayHintMs: this.lockManager.getWrongPasswordDelayMs(det.scopeId),
    });
    if (!pw) return false;
    try {
      await this.lockManager.unlockEnvelopeWithPassword(logicalPath, raw, pw);
      if (this.state.settings.useSamePasswordForLocks && !this.sessionMainPassword) {
        this.sessionMainPassword = pw;
      }
      await this.markSessionLockState(true);
      this.updateStatusBar(this.syncEngine.getStatus());
      this.explorerMask.update();
      return true;
    } catch (err) {
      new Notice(`Unlock failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async pullAndShowDifferences(): Promise<void> {
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Read-only mode disables network calls.");
      return;
    }
    if (!(await this.ensureSyncKeyUnlocked())) return;
    this.setProgress(true, 5, "Starting pull...");
    try {
      const result = await this.syncEngine.checkRemote((pct, step) => {
        this.setProgress(true, pct, step);
      });
      this.setProgress(false, 100, result.hasDifferences ? "Differences found" : "Up to date");
      if (!result.hasDifferences) {
        new Notice(result.revisionCheck.message || "Up to date.");
        return;
      }
      if (!result.remoteManifest) return;
      this.openDiffModal(result.revisionCheck.message, result.diffRows, result.remoteManifest);
    } catch (err) {
      this.setProgress(false, 0, "");
      new Notice(`Pull failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private openDiffModal(
    headingMessage: string,
    rows: DiffRow[],
    remoteManifest: SyncManifest,
    refSha?: string,
  ): void {
    new DiffTableModal(this.app, {
      headingMessage,
      rows,
      remoteManifest,
      isScopeUnlocked: (scopeId) => this.lockManager.isScopeUnlocked(scopeId),
      onUnlockForRow: async (row) => {
        if (!row.lockScopeId) return false;
        const pw = await this.askPassword({
          title: `Unlock ${row.itemName}`,
          subtitle: "Unlock in memory to inspect differences or merge.",
          delayHintMs: this.lockManager.getWrongPasswordDelayMs(row.lockScopeId),
        });
        if (!pw) return false;
        try {
          await this.lockManager.unlockScope(row.lockScopeId, pw);
          await this.markSessionLockState(true);
          this.explorerMask.update();
          return true;
        } catch (err) {
          new Notice(`Unlock failed: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      },
      onViewDiff: async (row) => {
        try {
          const localBytes = (await this.storage.exists(row.logicalPath))
            ? await this.storage.readBytes(row.logicalPath)
            : new Uint8Array(0);
          const localDec = await this.lockManager.decryptFileBytesInMemory(
            row.logicalPath,
            localBytes,
          );
          let remoteText = "(deleted remotely)";
          if (row.remoteEntry) {
            const { fileBytes: rawRemote } = await this.syncEngine.downloadAndDecryptEntry(
              row.remoteEntry,
              refSha,
            );
            const remDec = await this.lockManager.decryptFileBytesInMemory(
              row.logicalPath,
              rawRemote,
            );
            remoteText = utf8Decode(remDec.plaintext);
            if (remDec.lockState === "locked") zeroBytes(remDec.plaintext);
          }
          const localText = utf8Decode(localDec.plaintext);
          if (localDec.lockState === "locked") zeroBytes(localDec.plaintext);
          new DiffPreviewModal(this.app, row.logicalPath, localText, remoteText).open();
        } catch (err) {
          new Notice(`Could not view diff: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
      onAction: async (row, action: Exclude<DiffAction, "view-diff">) => {
        let confirmedDestructive = false;
        if (action === "use-remote" && row.requiresConfirmation) {
          confirmedDestructive = await new Promise<boolean>((resolve) => {
            new ConfirmDestructiveModal(this.app, {
              title: `Confirm ${row.confirmationReason}`,
              message: `Applying remote change will modify/delete "${row.logicalPath}".`,
              onConfirm: resolve,
            }).open();
          });
          if (!confirmedDestructive) return;
        }
        const res = await this.syncEngine.resolveDiffRow({
          row,
          action,
          remoteManifest,
          confirmedDestructive,
          refSha,
        });
        new Notice(res.message, 6000);
      },
      onPushAfterReview: async () => {
        this.setProgress(true, 5, "Pushing...");
        try {
          const res = await this.syncEngine.pushLocal({
            manual: true,
            afterDiffReview: true,
            onProgress: (pct, step) => this.setProgress(true, pct, step),
          });
          this.setProgress(false, res.pushed ? 100 : 0, res.pushed ? "Push complete" : "");
          new Notice(
            res.pushed
              ? `Pushed ${res.uploadedBlobCount} file(s).`
              : res.reason ?? "Push skipped.",
          );
        } catch (err) {
          this.setProgress(false, 0, "");
          new Notice(`Push failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    }).open();
  }

  async syncNowManual(): Promise<void> {
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Read-only mode disables sync.");
      return;
    }
    if (!(await this.ensureSyncKeyUnlocked())) return;
    const isGitHub = this.state.settings.primaryProvider === "github";
    const verb = isGitHub ? "Push" : "Sync";
    this.setProgress(true, 5, `Starting ${verb.toLowerCase()}...`);
    try {
      const check = await this.syncEngine.checkRemote((pct, step) => {
        this.setProgress(true, Math.round(pct * 0.4), step);
      });
      if (check.hasDifferences && check.remoteManifest) {
        this.setProgress(false, 0, "");
        this.openDiffModal(check.revisionCheck.message, check.diffRows, check.remoteManifest);
        return;
      }
      const res = await this.syncEngine.pushLocal({
        manual: true,
        onProgress: (pct, step) => this.setProgress(true, 40 + Math.round(pct * 0.6), step),
      });
      this.setProgress(
        false,
        res.pushed ? 100 : 0,
        res.pushed ? `${verb} complete (${res.uploadedBlobCount} uploaded)` : res.reason ?? "",
      );
      new Notice(
        res.pushed
          ? `${verb} complete: ${res.uploadedBlobCount} file(s) uploaded.`
          : res.reason ?? `${verb} skipped.`,
      );
    } catch (err) {
      this.setProgress(false, 0, "");
      new Notice(`${verb} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async trimGitHubHistory(): Promise<void> {
    if (this.syncEngine.getStartupMode() === "read-only") {
      new Notice("Read-only mode disables network calls.");
      return;
    }
    const gh = this.state.settings.github;
    if (gh.keepLastNCommits <= 0) {
      new Notice("Commit history limit is 0 (keep all). Set a positive number to trim.");
      return;
    }
    const provider = this.makeProvider("github");
    if (!provider || !provider.trimHistory) return;
    const confirmed = await new Promise<boolean>((resolve) => {
      new ConfirmDestructiveModal(this.app, {
        title: "Trim commit history",
        message: `Keep only the latest ${gh.keepLastNCommits} commit(s) in ${gh.repo}? Older commits are dropped from the branch.`,
        onConfirm: resolve,
      }).open();
    });
    if (!confirmed) return;
    try {
      const res = await provider.trimHistory(gh.keepLastNCommits);
      new Notice(res.reason ?? `Kept ${res.keptCommits} commit(s).`);
    } catch (err) {
      new Notice(`Trim failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  openPendingModal(): void {
    const s = this.state.settings;
    const p = this.state.pending;
    new PendingListModal(this.app, {
      status: this.syncEngine.getStatus(),
      lastSyncedAt: s.lastSyncedAt,
      lastSyncedBy: s.lastSyncedByDevice,
      lastError: p.lastError,
      pendingLocal: p.pendingLocalChanges,
      queuedConflicts: p.queuedConflicts,
      lastAutoApplied: p.lastAutoApplied,
    }).open();
  }

  async runEncryptedExport(): Promise<void> {
    const pw = await this.askPassword({
      title: "Export encrypted backup",
      subtitle: "Creates one offline-decryptable .asexport file containing your vault.",
      confirmMode: true,
    });
    if (!pw) return;
    const cfg = this.getConfigDir();
    const paths = (await this.storage.listVaultFiles()).filter(
      (p) => !shouldIgnoreVaultPath(p, cfg),
    );
    const files = [];
    for (const p of paths) {
      const data = await this.storage.readBytes(p);
      const det = detectLockStateFromBytes(p, data);
      files.push({
        logicalPath: normalizeVaultPath(p),
        lockState: det.lockState,
        data,
      });
    }
    const archive = await createEncryptedExportArchive(
      files,
      pw,
      this.state.settings.kdf.opsLimit,
      this.state.settings.kdf.memLimit,
    );
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const exportPath = `${cfg}/plugins/astralsync/exports/astralsync-${stamp}.asexport`;
    await this.storage.writeBytes(exportPath, archive);
    new Notice(`Backup saved to ${exportPath} (${files.length} files).`, 7000);
  }
}
