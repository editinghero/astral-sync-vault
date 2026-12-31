import { Modal, Notice, Platform, type App } from "obsidian";
import type {
  DiffAction,
  DiffRow,
  HttpClient,
  RemoteCommitSummary,
  SkippedLargeFile,
  SyncManifest,
  SyncVaultHeader,
} from "../types";
import { unlockSyncVaultHeader, zeroBytes } from "../crypto/envelope";
import {
  GitHubSyncProvider,
  pollGitHubDeviceToken,
  startGitHubDeviceFlow,
} from "../sync/providers/github";
import {
  GoogleDriveSyncProvider, driveFolderName,
  buildGoogleOAuthUrl,
  exchangeGoogleOAuthCode,
  extractGoogleAuthCode,
  generatePkcePair,
} from "../sync/providers/gdrive";
import { filterDiffRows } from "../sync/manifest";
import { formatUnifiedDiff } from "../diff/text-diff";

/**
 * Applies top-aligned, keyboard-safe styling on mobile so password inputs and
 * buttons stay visible above the Android/iOS software keyboard.
 */
function makeKeyboardSafeModal(modal: Modal, extraCls?: string): void {
  modal.containerEl.addClass("astralsync-modal-container");
  modal.modalEl.addClass("astralsync-modal");
  if (extraCls) modal.modalEl.addClass(extraCls);
}

function attachFocusScroll(input: HTMLElement): void {
  input.addEventListener("focus", () => {
    window.setTimeout(() => {
      try {
        input.scrollIntoView({ block: "center", behavior: "smooth" });
      } catch {
        // ignore
      }
    }, 250);
  });
}

export class PasswordPromptModal extends Modal {
  private readonly titleText: string;
  private readonly subtitle: string;
  private readonly confirmMode: boolean;
  private readonly delayHintMs: number;
  private readonly onSubmit: (password: string | null) => void;
  private resolved = false;

  constructor(
    app: App,
    opts: {
      title: string;
      subtitle: string;
      confirmMode?: boolean;
      delayHintMs?: number;
      onSubmit: (password: string | null) => void;
    },
  ) {
    super(app);
    this.titleText = opts.title;
    this.subtitle = opts.subtitle;
    this.confirmMode = Boolean(opts.confirmMode);
    this.delayHintMs = opts.delayHintMs ?? 0;
    this.onSubmit = opts.onSubmit;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.titleText });
    contentEl.createEl("p", { text: this.subtitle });

    if (this.delayHintMs > 0) {
      contentEl.createEl("p", {
        cls: "astralsync-warning-text",
        text: `Short delay after wrong attempts (${(this.delayHintMs / 1000).toFixed(1)}s).`,
      });
    }

    const input = contentEl.createEl("input", {
      type: "password",
      attr: { placeholder: "Password", style: "width:100%; margin:8px 0;" },
    });
    attachFocusScroll(input);

    let confirmInput: HTMLInputElement | null = null;
    if (this.confirmMode) {
      confirmInput = contentEl.createEl("input", {
        type: "password",
        attr: { placeholder: "Confirm password", style: "width:100%; margin:8px 0;" },
      });
      attachFocusScroll(confirmInput);
    }

    const submit = () => {
      const pw = input.value;
      if (!pw) {
        new Notice("Password cannot be empty.");
        return;
      }
      if (this.confirmMode && confirmInput && pw !== confirmInput.value) {
        new Notice("Passwords do not match.");
        return;
      }
      this.resolved = true;
      this.close();
      this.onSubmit(pw);
    };

    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const okBtn = row.createEl("button", {
      text: this.confirmMode ? "Confirm" : "Unlock",
      cls: "mod-cta",
    });
    okBtn.addEventListener("click", submit);

    const cancelBtn = row.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => {
      this.resolved = true;
      this.close();
      this.onSubmit(null);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !this.confirmMode) submit();
    });
    confirmInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });

    window.setTimeout(() => input.focus(), 60);
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) this.onSubmit(null);
  }
}


export class ConfirmDestructiveModal extends Modal {
  private readonly titleText: string;
  private readonly message: string;
  private readonly onConfirm: (confirmed: boolean) => void;
  private resolved = false;

  constructor(
    app: App,
    opts: { title: string; message: string; onConfirm: (confirmed: boolean) => void },
  ) {
    super(app);
    this.titleText = opts.title;
    this.message = opts.message;
    this.onConfirm = opts.onConfirm;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.titleText });
    contentEl.createEl("p", { text: this.message });
    contentEl.createEl("p", {
      cls: "astralsync-warning-text",
      text: "A backup copy is saved automatically before applying.",
    });
    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const yesBtn = row.createEl("button", {
      text: "Proceed",
      cls: "mod-warning",
    });
    yesBtn.addEventListener("click", () => {
      this.resolved = true;
      this.close();
      this.onConfirm(true);
    });
    const noBtn = row.createEl("button", { text: "Cancel" });
    noBtn.addEventListener("click", () => {
      this.resolved = true;
      this.close();
      this.onConfirm(false);
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) this.onConfirm(false);
  }
}

export class WarningsModal extends Modal {
  private readonly onAcknowledge?: () => void;

  constructor(app: App, onAcknowledge?: () => void) {
    super(app);
    this.onAcknowledge = onAcknowledge;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Privacy & Safety Notes" });

    const list = contentEl.createEl("ul");
    const warnings = [
      "Forgotten passwords cannot be recovered.",
      "File Recovery, search indexes, app caches, device backups, and other plugins may keep copies of unlocked text.",
      "Do not run another sync service (such as iCloud, Dropbox, Syncthing, Obsidian Sync, or Git) on the same vault.",
      "Local file and folder names are NOT encrypted on disk (so Obsidian links keep working). Use neutral names for sensitive notes or folders.",
      "Commit history trimming removes older commits from your branch but is not guaranteed secure erasure on remote servers.",
      "Keep periodic encrypted backup archives (.asexport) stored separately.",
    ];
    for (const w of warnings) {
      list.createEl("li", { text: w });
    }

    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const btn = row.createEl("button", {
      text: this.onAcknowledge ? "Continue" : "Close",
      cls: "mod-cta",
    });
    btn.addEventListener("click", () => {
      this.close();
      this.onAcknowledge?.();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class DiffPreviewModal extends Modal {
  private readonly titleText: string;
  private readonly leftText: string;
  private readonly rightText: string;

  constructor(app: App, titleText: string, leftText: string, rightText: string) {
    super(app);
    this.titleText = titleText;
    this.leftText = leftText;
    this.rightText = rightText;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: `Diff: ${this.titleText}` });
    contentEl.createEl("p", {
      text: "'-' = this device, '+' = remote version.",
    });
    const pre = contentEl.createEl("pre", { cls: "astralsync-diff-pre" });
    pre.textContent = formatUnifiedDiff(this.leftText, this.rightText);
    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const closeBtn = row.createEl("button", { text: "Close" });
    closeBtn.addEventListener("click", () => this.close());
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export interface DiffTableModalDeps {
  headingMessage: string;
  rows: DiffRow[];
  remoteManifest: SyncManifest;
  isScopeUnlocked: (scopeId: string) => boolean;
  onUnlockForRow: (row: DiffRow) => Promise<boolean>;
  onViewDiff: (row: DiffRow) => Promise<void>;
  onAction: (
    row: DiffRow,
    action: Exclude<DiffAction, "view-diff">,
  ) => Promise<void>;
  onPushAfterReview?: () => Promise<void>;
}

export class DiffTableModal extends Modal {
  private readonly deps: DiffTableModalDeps;
  private noteFilter = "";
  private folderFilter = "/";
  private rowsContainer!: HTMLElement;

  constructor(app: App, deps: DiffTableModalDeps) {
    super(app);
    this.deps = deps;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Differences" });
    contentEl.createEl("p", { text: this.deps.headingMessage });

    if (this.deps.rows.length === 0) {
      contentEl.createEl("p", { text: "No differences to display." });
      return;
    }

    const filters = contentEl.createDiv({ cls: "astralsync-diff-filters" });
    const noteInput = filters.createEl("input", {
      type: "text",
      attr: { placeholder: "Filter by note path" },
    });
    attachFocusScroll(noteInput);
    noteInput.addEventListener("input", () => {
      this.noteFilter = noteInput.value.trim();
      this.renderRows();
    });

    const folders = new Set<string>(["/"]);
    for (const r of this.deps.rows) {
      folders.add(r.folder);
      const parts = r.folder.split("/").filter(Boolean);
      let acc = "";
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        folders.add(acc);
      }
    }
    const folderSelect = filters.createEl("select");
    for (const f of Array.from(folders).sort()) {
      folderSelect.createEl("option", { value: f, text: f === "/" ? "All folders" : f });
    }
    folderSelect.addEventListener("change", () => {
      this.folderFilter = folderSelect.value;
      this.renderRows();
    });

    this.rowsContainer = contentEl.createDiv();
    this.renderRows();

    if (this.deps.onPushAfterReview) {
      const footer = contentEl.createDiv({ cls: "astralsync-button-row" });
      const pushBtn = footer.createEl("button", {
        text: "Push reviewed state",
        cls: "mod-cta",
      });
      pushBtn.addEventListener("click", () => {
        void (async () => {
          await this.deps.onPushAfterReview?.();
          this.close();
        })();
      });
    }
  }

  private renderActionButtons(container: HTMLElement, row: DiffRow): void {
    const lockedAndNotUnlocked =
      row.isLocked && Boolean(row.lockScopeId) && !this.deps.isScopeUnlocked(row.lockScopeId!);

    if (lockedAndNotUnlocked) {
      const unlockBtn = container.createEl("button", { text: "Unlock" });
      unlockBtn.addEventListener("click", () => {
        void (async () => {
          const ok = await this.deps.onUnlockForRow(row);
          if (ok) this.renderRows();
        })();
      });
    }

    const labelMap: Record<DiffAction, string> = {
      "view-diff": "View diff",
      "keep-local": "Keep local",
      "use-remote": "Use remote",
      merge: "Merge",
      "keep-both": "Keep both",
    };

    for (const action of row.availableActions) {
      if (action === "view-diff" && lockedAndNotUnlocked) continue;
      const btn = container.createEl("button", { text: labelMap[action] });
      btn.addEventListener("click", () => {
        void (async () => {
          if (action === "view-diff") {
            await this.deps.onViewDiff(row);
          } else {
            await this.deps.onAction(row, action);
            this.renderRows();
          }
        })();
      });
    }
  }

  private renderRows(): void {
    this.rowsContainer.empty();
    const filtered = filterDiffRows(this.deps.rows, {
      notePath: this.noteFilter || undefined,
      folderPrefix: this.folderFilter,
    });
    if (filtered.length === 0) {
      this.rowsContainer.createEl("p", { text: "No matching items." });
      return;
    }

    if (!Platform.isMobile) {
      const wrap = this.rowsContainer.createDiv({ cls: "astralsync-diff-table-wrap" });
      const table = wrap.createEl("table", { cls: "astralsync-diff-table" });
      const thead = table.createEl("thead");
      const hrow = thead.createEl("tr");
      for (const h of ["Item", "Folder", "Change", "This device", "Remote", "Synced by", "Action"]) {
        hrow.createEl("th", { text: h });
      }
      const tbody = table.createEl("tbody");
      for (const row of filtered) {
        const lockedRedacted =
          row.isLocked && Boolean(row.lockScopeId) && !this.deps.isScopeUnlocked(row.lockScopeId!);
        const tr = tbody.createEl("tr");
        tr.createEl("td", { text: lockedRedacted ? `[Locked] ${row.itemName}` : row.itemName });
        tr.createEl("td", { text: row.folder });
        tr.createEl("td", { text: row.changeType });
        tr.createEl("td", { text: lockedRedacted ? "(locked)" : row.localStatus });
        tr.createEl("td", { text: lockedRedacted ? "(locked)" : row.remoteStatus });
        tr.createEl("td", { text: `${row.syncedBy} | ${row.syncedAt}` });
        const actTd = tr.createEl("td");
        const actWrap = actTd.createDiv({ cls: "astralsync-diff-actions" });
        this.renderActionButtons(actWrap, row);
      }
    }

    const cards = this.rowsContainer.createDiv({
      cls: Platform.isMobile
        ? "astralsync-diff-cards astralsync-diff-cards-mobile"
        : "astralsync-diff-cards",
    });
    for (const row of filtered) {
      const lockedRedacted =
        row.isLocked && Boolean(row.lockScopeId) && !this.deps.isScopeUnlocked(row.lockScopeId!);
      const card = cards.createDiv({ cls: "astralsync-diff-card" });
      card.createEl("strong", { text: lockedRedacted ? `[Locked] ${row.itemName}` : row.itemName });
      const meta = card.createDiv({ cls: "astralsync-diff-card-meta" });
      meta.createSpan({ text: `Change: ${row.changeType}` });
      meta.createSpan({ text: `Folder: ${row.folder}` });
      if (!lockedRedacted) {
        meta.createSpan({ text: `Local: ${row.localStatus}` });
        meta.createSpan({ text: `Remote: ${row.remoteStatus}` });
      }
      meta.createSpan({ text: `By: ${row.syncedBy}` });
      meta.createSpan({ text: `At: ${row.syncedAt}` });
      const actWrap = card.createDiv({ cls: "astralsync-diff-actions" });
      this.renderActionButtons(actWrap, row);
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class PendingListModal extends Modal {
  private readonly summary: {
    status: string;
    lastSyncedAt: string | null;
    lastSyncedBy: string | null;
    lastError: string | null;
    pendingLocal: DiffRow[];
    queuedConflicts: DiffRow[];
    lastAutoApplied: Array<{ logicalPath: string; changeType: string; appliedAt: string; backupPath: string }>;
  };

  constructor(app: App, summary: PendingListModal["summary"]) {
    super(app);
    this.summary = summary;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Pending & Backups" });
    contentEl.createEl("p", { text: `Status: ${this.summary.status}` });
    contentEl.createEl("p", {
      text: `Last synced: ${this.summary.lastSyncedAt ?? "never"} (${this.summary.lastSyncedBy ?? "n/a"})`,
    });
    if (this.summary.lastError) {
      contentEl.createEl("p", {
        cls: "astralsync-warning-text",
        text: `Last error: ${this.summary.lastError}`,
      });
    }

    contentEl.createEl("h3", { text: `Pending (${this.summary.pendingLocal.length})` });
    if (this.summary.pendingLocal.length === 0) {
      contentEl.createEl("p", { text: "None." });
    } else {
      const ul = contentEl.createEl("ul");
      for (const r of this.summary.pendingLocal) ul.createEl("li", { text: `${r.logicalPath} - ${r.changeType}` });
    }

    contentEl.createEl("h3", { text: `Conflicts (${this.summary.queuedConflicts.length})` });
    if (this.summary.queuedConflicts.length === 0) {
      contentEl.createEl("p", { text: "None." });
    } else {
      const ul = contentEl.createEl("ul");
      for (const r of this.summary.queuedConflicts) ul.createEl("li", { text: `${r.logicalPath} - ${r.changeType}` });
    }

    contentEl.createEl("h3", { text: `Recent auto-applied (${this.summary.lastAutoApplied.length})` });
    if (this.summary.lastAutoApplied.length === 0) {
      contentEl.createEl("p", { text: "None." });
    } else {
      const ul = contentEl.createEl("ul");
      for (const a of this.summary.lastAutoApplied.slice(0, 20)) {
        ul.createEl("li", {
          text: `${a.logicalPath} (${a.changeType}) - backup: ${a.backupPath || "new file"}`,
        });
      }
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class GitHubDeviceLoginModal extends Modal {
  private readonly http: HttpClient;
  private readonly clientId: string;
  private readonly onAuthorized: (tokens: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
  }) => Promise<void>;
  private cancelled = false;
  private pollTimer: number | null = null;

  constructor(
    app: App,
    opts: {
      http: HttpClient;
      clientId: string;
      onAuthorized: (tokens: {
        accessToken: string;
        refreshToken: string;
        expiresAt: number;
      }) => Promise<void>;
    },
  ) {
    super(app);
    this.http = opts.http;
    this.clientId = opts.clientId;
    this.onAuthorized = opts.onAuthorized;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "GitHub Sign-In" });
    const statusEl = contentEl.createEl("p", { text: "Requesting one-time code..." });
    const codeBox = contentEl.createDiv({ cls: "astralsync-device-code-box" });
    codeBox.hide();

    const btnRow = contentEl.createDiv({ cls: "astralsync-button-row" });
    const cancelBtn = btnRow.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => {
      this.cancelled = true;
      this.close();
    });

    void (async () => {
      try {
        const flow = await startGitHubDeviceFlow(this.http, this.clientId);
        if (this.cancelled) return;
        statusEl.setText(`Open ${flow.verificationUri} and enter this code:`);
        codeBox.show();
        codeBox.setText(flow.userCode);

        const copyBtn = btnRow.createEl("button", { text: "Copy code" });
        copyBtn.addEventListener("click", () => {
          void navigator.clipboard?.writeText(flow.userCode).then(
            () => new Notice("Code copied."),
            () => new Notice(`Code: ${flow.userCode}`),
          );
        });
        const openBtn = btnRow.createEl("button", { text: "Open GitHub", cls: "mod-cta" });
        openBtn.addEventListener("click", () => window.open(flow.verificationUri, "_blank"));

        const pollStateEl = contentEl.createEl("p", {
          cls: "astralsync-action-desc",
          text: "Waiting for approval...",
        });

        const deadline = Date.now() + flow.expiresIn * 1000;
        let intervalMs = flow.interval * 1000;

        const schedulePoll = () => {
          if (this.cancelled) return;
          if (Date.now() >= deadline) {
            pollStateEl.setText("Code expired. Try again.");
            return;
          }
          this.pollTimer = window.setTimeout(() => {
            void (async () => {
              if (this.cancelled) return;
              try {
                const res = await pollGitHubDeviceToken(this.http, this.clientId, flow.deviceCode);
                if (this.cancelled) return;
                if (res.status === "pending") {
                  schedulePoll();
                } else if (res.status === "slow_down") {
                  intervalMs = Math.max(intervalMs + 5000, res.interval * 1000);
                  schedulePoll();
                } else {
                  await this.onAuthorized({
                    accessToken: res.accessToken,
                    refreshToken: res.refreshToken,
                    expiresAt: res.expiresAt,
                  });
                  this.close();
                }
              } catch (err) {
                pollStateEl.setText(
                  `Failed: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            })();
          }, intervalMs);
        };
        schedulePoll();
      } catch (err) {
        statusEl.setText(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }

  override onClose(): void {
    this.cancelled = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.contentEl.empty();
  }
}

export class NotePickerModal extends Modal {
  private readonly files: string[];
  private readonly onPick: (path: string) => void;
  private filter = "";
  private listEl!: HTMLElement;

  constructor(app: App, files: string[], onPick: (path: string) => void) {
    super(app);
    this.files = files;
    this.onPick = onPick;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Choose file to lock" });
    const search = contentEl.createEl("input", {
      type: "text",
      attr: { placeholder: "Search...", style: "width:100%; margin:8px 0;" },
    });
    attachFocusScroll(search);
    search.addEventListener("input", () => {
      this.filter = search.value.trim().toLowerCase();
      this.renderList();
    });
    this.listEl = contentEl.createDiv({ attr: { style: "max-height:48vh; overflow-y:auto;" } });
    this.renderList();
  }

  private renderList(): void {
    this.listEl.empty();
    const matches = this.files.filter(
      (f) => !this.filter || f.toLowerCase().includes(this.filter),
    );
    if (matches.length === 0) {
      this.listEl.createEl("p", { text: "No matching files." });
      return;
    }
    for (const f of matches.slice(0, 60)) {
      const row = this.listEl.createDiv({ cls: "astralsync-lock-item" });
      row.createDiv({ cls: "astralsync-action-title", text: f });
      const btn = row.createEl("button", { text: "Lock", cls: "mod-cta" });
      btn.addEventListener("click", () => {
        this.close();
        this.onPick(f);
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class CommitPickerModal extends Modal {
  private readonly commits: RemoteCommitSummary[];
  private readonly onPick: (sha: string) => void;

  constructor(app: App, commits: RemoteCommitSummary[], onPick: (sha: string) => void) {
    super(app);
    this.commits = commits;
    this.onPick = onPick;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Restore from commit" });
    if (this.commits.length === 0) {
      contentEl.createEl("p", { text: "No commits found yet." });
      return;
    }
    const list = contentEl.createDiv({ attr: { style: "max-height:55vh; overflow-y:auto;" } });
    this.commits.forEach((c, idx) => {
      const row = list.createDiv({ cls: "astralsync-lock-item" });
      const info = row.createDiv({ cls: "astralsync-action-text" });
      info.createDiv({
        cls: "astralsync-action-title",
        text: `${idx === 0 ? "[Latest] " : ""}${c.sha.slice(0, 7)} - ${c.message}`,
      });
      info.createDiv({
        cls: "astralsync-action-desc",
        text: c.date ? new Date(c.date).toLocaleString() : "",
      });
      const btn = row.createEl("button", { text: "Review" });
      btn.addEventListener("click", () => {
        this.close();
        this.onPick(c.sha);
      });
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class SkippedFilesModal extends Modal {
  private readonly files: SkippedLargeFile[];
  private readonly limitMiB: number;

  constructor(app: App, files: SkippedLargeFile[], limitMiB: number) {
    super(app);
    this.files = files;
    this.limitMiB = limitMiB;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", {
      text: `Skipped ${this.files.length} file(s) over ${this.limitMiB} MiB`,
    });

    const hasEncryptOrPush = this.files.some(
      (f) => f.operation === "encrypt" || f.operation === "push",
    );
    const hasDecrypt = this.files.some((f) => f.operation === "decrypt");

    if (hasEncryptOrPush) {
      const box = contentEl.createDiv({ cls: "astralsync-warning-banner" });
      box.setText(
        `Files larger than ${this.limitMiB} MiB were skipped so the run could finish (they were NOT encrypted or uploaded unencrypted). Reduce file size, move/remove them, or raise the limit in Settings (safe mainly on Desktop; mobile Android/iOS and low-RAM devices should keep 15 MiB).`,
      );
    }
    if (hasDecrypt) {
      const box = contentEl.createDiv({ cls: "astralsync-warning-banner" });
      box.setText(
        `Encrypted files larger than ${this.limitMiB} MiB were skipped to protect memory. They are still encrypted (NOT corrupted). Decrypt them on Desktop, via scripts/offline-decrypt.mjs, or raise the limit in Settings.`,
      );
    }

    const list = contentEl.createDiv({ cls: "astralsync-skipped-list" });
    for (const f of this.files) {
      const row = list.createDiv({ cls: "astralsync-skipped-item" });
      row.createDiv({ cls: "astralsync-skipped-path", text: f.path });
      const mib = (f.sizeBytes / (1024 * 1024)).toFixed(1);
      row.createDiv({
        cls: "astralsync-skipped-meta",
        text: `${mib} MiB - skipped (${f.operation})`,
      });
    }

    const btnRow = contentEl.createDiv({ cls: "astralsync-button-row" });
    const closeBtn = btnRow.createEl("button", { text: "Close", cls: "mod-cta" });
    closeBtn.addEventListener("click", () => this.close());
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class ExportDoneModal extends Modal {
  private readonly exportPath: string;
  private readonly sizeMiB: string;
  private readonly fileCount: number;
  private readonly includesConfig: boolean;

  constructor(
    app: App,
    opts: {
      exportPath: string;
      sizeMiB: string;
      fileCount: number;
      includesConfig: boolean;
    },
  ) {
    super(app);
    this.exportPath = opts.exportPath;
    this.sizeMiB = opts.sizeMiB;
    this.fileCount = opts.fileCount;
    this.includesConfig = opts.includesConfig;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Export saved" });
    contentEl.createEl("p", {
      text: `Saved ${this.fileCount} file(s) (${this.sizeMiB} MiB)${this.includesConfig ? ", including Obsidian settings, themes, snippets, and other plugins (excluding AstralSync data/tokens, workspace layout, caches, and vault paths)." : "."}`,
    });

    const pathBox = contentEl.createDiv({ cls: "astralsync-warning-banner astralsync-error-box" });
    pathBox.setText(this.exportPath);

    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const copyBtn = row.createEl("button", { text: "Copy path" });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard?.writeText(this.exportPath).then(
        () => new Notice("Path copied."),
        () => new Notice(this.exportPath, 7000),
      );
    });
    const closeBtn = row.createEl("button", { text: "Close", cls: "mod-cta" });
    closeBtn.addEventListener("click", () => this.close());
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class ProgressModal extends Modal {
  private readonly titleText: string;
  private fillEl!: HTMLElement;
  private textEl!: HTMLElement;
  private allowClose = false;

  constructor(app: App, titleText: string) {
    super(app);
    this.titleText = titleText;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.titleText });
    const wrap = contentEl.createDiv({ cls: "astralsync-progress-wrap" });
    const bar = wrap.createDiv({ cls: "astralsync-progress-bar" });
    this.fillEl = bar.createDiv({ cls: "astralsync-progress-fill" });
    this.fillEl.setCssProps({ width: "0%" });
    this.textEl = wrap.createDiv({ cls: "astralsync-progress-text", text: "0% - Starting..." });
  }

  update(percent: number, step: string): void {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (this.fillEl) this.fillEl.setCssProps({ width: `${clamped}%` });
    if (this.textEl) this.textEl.setText(`${clamped}% - ${step}`);
  }

  override close(): void {
    if (!this.allowClose) return;
    super.close();
  }

  finish(): void {
    this.allowClose = true;
    super.close();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export interface SetupWizardDeps {
  http: HttpClient;
  initialProvider: "github" | "gdrive" | "none";
  deviceName: string;
  github: {
    authMethod: "pat" | "device-flow";
    clientId: string;
    owner: string;
    repo: string;
    branch: string;
    token: string;
  };
  gdrive: {
    clientId: string;
    clientSecret: string;
    accessToken: string;
    refreshToken: string;
    tokenExpiresAt: number;
    rootFolderId: string;
    folderName?: string;
    startPageToken: string;
    pollIntervalSeconds: number;
  };
  onFinish: (
    result: {
      provider: "github" | "gdrive" | "none";
      deviceName: string;
      github: SetupWizardDeps["github"] & {
        refreshToken?: string;
        tokenExpiresAt?: number;
        connectedUser?: string;
      };
      gdrive: SetupWizardDeps["gdrive"];
      encryptedBackup: boolean;
      mainPassword: string;
      useSamePasswordForLocks: boolean;
      keepLastNCommits: number;
      remoteExists: boolean;
      restoreMode: "full" | "config-only" | "none";
    },
    onProgress: (pct: number, step: string) => void,
  ) => Promise<void>;
}

/** Shows the Drive folder name, read-only until the user taps Edit. */
function renderDriveFolderField(box: HTMLElement, gd: SetupWizardDeps["gdrive"]): void {
  const original = { name: driveFolderName(gd.folderName), id: gd.rootFolderId, token: gd.startPageToken };
  box.createEl("label", { text: "Drive folder (use a different one for each vault)" });
  const row = box.createDiv({ cls: "astralsync-inline-controls" });
  const input = row.createEl("input", {
    type: "text",
    value: original.name,
    cls: "astralsync-input-grow",
    attr: { maxlength: "100" },
  });
  input.readOnly = true;
  attachFocusScroll(input);
  const editBtn = row.createEl("button", { text: "Edit" });
  editBtn.addEventListener("click", () => {
    input.readOnly = false;
    input.focus();
    input.select();
  });
  input.addEventListener("input", () => {
    gd.folderName = input.value.trim();
    const same = driveFolderName(gd.folderName) === original.name;
    gd.rootFolderId = same ? original.id : "";
    gd.startPageToken = same ? original.token : "";
  });
}

/**
 * First-run 3-step Setup Wizard:
 * Step 1: Connect GitHub (auto-detects owner & lets user pick/create private repo), Google Drive, or Local only.
 * Step 2: Create (or enter) one main password.
 * Step 3: Finish -> opens AstralSync Home (initializes empty repos cleanly without crashing!).
 */
export class SetupWizardModal extends Modal {
  private readonly deps: SetupWizardDeps;
  private step = 1;
  private provider: "github" | "gdrive" | "none";
  private deviceName: string;
  private gh: SetupWizardDeps["github"] & {
    refreshToken?: string;
    tokenExpiresAt?: number;
    connectedUser?: string;
  };
  private repos: Array<{ name: string; owner: string; fullName: string; defaultBranch: string }> = [];
  private newRepoName = "astralsync-vault";
  private gd: SetupWizardDeps["gdrive"];
  private gdrivePkceVerifier = "";
  private gdriveAuthCode = "";
  private readonly gdriveRedirect = "http://127.0.0.1:53682/callback";
  private mainPassword = "";
  private encryptedBackup = true;
  private remoteExists = false;
  private remoteVaultHeader: SyncVaultHeader | null = null;
  private restoreMode: "full" | "config-only" | "none" = "none";
  private useSamePasswordForLocks = true;
  private keepLastNCommits = 7;

  constructor(app: App, deps: SetupWizardDeps) {
    super(app);
    this.deps = deps;
    this.provider = deps.initialProvider;
    this.deviceName = deps.deviceName;
    this.gh = { ...deps.github, branch: deps.github.branch || "main" };
    this.gd = { ...deps.gdrive };
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    this.renderStep();
  }

  private async connectAndLoadGitHubRepos(): Promise<void> {
    const tempGh = new GitHubSyncProvider(() => ({
      ...this.gh,
      refreshToken: this.gh.refreshToken ?? "",
      tokenExpiresAt: this.gh.tokenExpiresAt ?? 0,
      connectedUser: this.gh.connectedUser ?? "",
      keepLastNCommits: this.keepLastNCommits,
      cooldownSeconds: 30,
    }), this.deps.http);
    const info = await tempGh.fetchUserAndRepos();
    this.gh.connectedUser = info.login;
    this.gh.owner = info.login;
    this.repos = info.repos;
    if (!this.gh.repo && info.repos.length > 0) {
      this.gh.owner = info.repos[0].owner;
      this.gh.repo = info.repos[0].name;
      this.gh.branch = info.repos[0].defaultBranch;
    }
  }

  private async createGitHubRepo(name: string): Promise<void> {
    const tempGh = new GitHubSyncProvider(() => ({
      ...this.gh,
      refreshToken: this.gh.refreshToken ?? "",
      tokenExpiresAt: this.gh.tokenExpiresAt ?? 0,
      connectedUser: this.gh.connectedUser ?? "",
      keepLastNCommits: this.keepLastNCommits,
      cooldownSeconds: 30,
    }), this.deps.http);
    const created = await tempGh.createPrivateRepo(name);
    this.gh.owner = created.owner;
    this.gh.repo = created.repo;
    this.gh.branch = created.branch;
    this.repos = [
      { name: created.repo, owner: created.owner, fullName: `${created.owner}/${created.repo}`, defaultBranch: created.branch },
      ...this.repos,
    ];
  }

  private renderStep(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: `Setup (${this.step}/3)` });

    if (this.step === 1) {
      const nameRow = contentEl.createDiv({ cls: "astralsync-form-row" });
      nameRow.createEl("label", { text: "Device name" });
      const nameIn = nameRow.createEl("input", { type: "text", value: this.deviceName });
      attachFocusScroll(nameIn);
      nameIn.addEventListener("input", () => (this.deviceName = nameIn.value.trim() || "Device"));

      const choiceRow = contentEl.createDiv({ cls: "astralsync-button-row" });
      for (const opt of [
        { id: "github" as const, label: "GitHub" },
        { id: "gdrive" as const, label: "Google Drive" },
        { id: "none" as const, label: "Local only" },
      ]) {
        const b = choiceRow.createEl("button", {
          text: opt.label,
          cls: this.provider === opt.id ? "mod-cta" : "",
        });
        b.addEventListener("click", () => {
          this.provider = opt.id;
          this.renderStep();
        });
      }

      if (this.provider === "github") {
        const box = contentEl.createDiv({ cls: "astralsync-group astralsync-mt" });
        const mRow = box.createDiv({ cls: "astralsync-button-row" });
        for (const m of [
          { id: "pat" as const, label: "Token (PAT)" },
          { id: "device-flow" as const, label: "GitHub App Login" },
        ]) {
          const mb = mRow.createEl("button", {
            text: m.label,
            cls: this.gh.authMethod === m.id ? "mod-cta" : "",
          });
          mb.addEventListener("click", () => {
            this.gh.authMethod = m.id;
            this.renderStep();
          });
        }

        if (this.gh.authMethod === "pat") {
          const tokIn = box.createEl("input", {
            type: "password",
            value: this.gh.token,
            attr: { placeholder: "Paste GitHub token", style: "width:100%; margin:8px 0;" },
          });
          attachFocusScroll(tokIn);
          tokIn.addEventListener("input", () => (this.gh.token = tokIn.value.trim()));
          const connBtn = box.createEl("button", { text: "Load my repos" });
          connBtn.addEventListener("click", () => {
            void (async () => {
              if (!this.gh.token) {
                new Notice("Paste your token first.");
                return;
              }
              connBtn.disabled = true;
              try {
                await this.connectAndLoadGitHubRepos();
                new Notice(`Connected as @${this.gh.connectedUser}.`);
                this.renderStep();
              } catch (err) {
                new Notice(`Error: ${err instanceof Error ? err.message : String(err)}`);
              } finally {
                connBtn.disabled = false;
              }
            })();
          });
        } else {
          const cidIn = box.createEl("input", {
            type: "text",
            value: this.gh.clientId,
            attr: { placeholder: "GitHub App Client ID", style: "width:100%; margin:8px 0;" },
          });
          attachFocusScroll(cidIn);
          cidIn.addEventListener("input", () => (this.gh.clientId = cidIn.value.trim()));
          const signBtn = box.createEl("button", {
            text: this.gh.token ? "Signed in" : "Sign in with GitHub",
            cls: "mod-cta",
          });
          signBtn.addEventListener("click", () => {
            if (!this.gh.clientId) {
              new Notice("Enter Client ID first.");
              return;
            }
            new GitHubDeviceLoginModal(this.app, {
              http: this.deps.http,
              clientId: this.gh.clientId,
              onAuthorized: async (tokens) => {
                this.gh.token = tokens.accessToken;
                this.gh.refreshToken = tokens.refreshToken;
                this.gh.tokenExpiresAt = tokens.expiresAt;
                try {
                  await this.connectAndLoadGitHubRepos();
                } catch {
                  // repo selector still works
                }
                this.renderStep();
              },
            }).open();
          });
        }

        if (this.gh.token) {
          if (this.repos.length > 0) {
            const selLabel = box.createEl("label", {
              text: "Select private repo",
              attr: { style: "display:block; margin-top:10px; font-size:0.85em;" },
            });
            const sel = box.createEl("select", { attr: { style: "width:100%; margin:4px 0;" } });
            for (const r of this.repos) {
              const opt = sel.createEl("option", { value: r.fullName, text: r.fullName });
              if (r.owner === this.gh.owner && r.name === this.gh.repo) opt.selected = true;
            }
            sel.addEventListener("change", () => {
              const picked = this.repos.find((r) => r.fullName === sel.value);
              if (picked) {
                this.gh.owner = picked.owner;
                this.gh.repo = picked.name;
                this.gh.branch = picked.defaultBranch;
              }
            });
            void selLabel;
          }

          const newRepoRow = box.createDiv({ cls: "astralsync-inline-controls astralsync-mt" });
          const newRepoIn = newRepoRow.createEl("input", {
            type: "text",
            value: this.newRepoName,
            attr: { placeholder: "Or create new private repo", style: "flex:1;" },
          });
          attachFocusScroll(newRepoIn);
          newRepoIn.addEventListener("input", () => (this.newRepoName = newRepoIn.value.trim()));
          const createBtn = newRepoRow.createEl("button", { text: "Create repo" });
          createBtn.addEventListener("click", () => {
            void (async () => {
              createBtn.disabled = true;
              try {
                await this.createGitHubRepo(this.newRepoName || "astralsync-vault");
                new Notice(`Created ${this.gh.owner}/${this.gh.repo}.`);
                this.renderStep();
              } catch (err) {
                new Notice(`Create failed: ${err instanceof Error ? err.message : String(err)}`);
              } finally {
                createBtn.disabled = false;
              }
            })();
          });
        }
      } else if (this.provider === "gdrive") {
        const box = contentEl.createDiv({ cls: "astralsync-group astralsync-mt" });
        const cidIn = box.createEl("input", {
          type: "text",
          value: this.gd.clientId,
          cls: "astralsync-input-full",
          attr: { placeholder: "Google OAuth Client ID (...apps.googleusercontent.com)" },
        });
        attachFocusScroll(cidIn);
        cidIn.addEventListener("input", () => (this.gd.clientId = cidIn.value.trim()));

        const secIn = box.createEl("input", {
          type: "password",
          value: this.gd.clientSecret,
          cls: "astralsync-input-full",
          attr: { placeholder: "Google OAuth Client Secret (required for Desktop clients)" },
        });
        attachFocusScroll(secIn);
        secIn.addEventListener("input", () => (this.gd.clientSecret = secIn.value.trim()));

        const isConnected = Boolean(this.gd.accessToken.trim() || this.gd.refreshToken.trim());
        if (isConnected) renderDriveFolderField(box, this.gd);
        if (isConnected) {
          box.createDiv({
            cls: "astralsync-helper-text",
            text: "Signed in to Google Drive. Tap Next to check for an existing vault.",
          });
          const discBtn = box.createEl("button", { text: "Disconnect Google Drive" });
          discBtn.addEventListener("click", () => {
            this.gd.accessToken = "";
            this.gd.refreshToken = "";
            this.gd.tokenExpiresAt = 0;
            this.gd.rootFolderId = "";
            this.gd.startPageToken = "";
            this.remoteExists = false;
            this.remoteVaultHeader = null;
            this.restoreMode = "none";
            this.renderStep();
          });
        } else {
          box.createDiv({
            cls: "astralsync-helper-text",
            text: "Tap Get login URL, sign in, copy the full redirected URL (even if the browser says site cannot be reached), paste it below, and tap Save code.",
          });
          const authBtnRow = box.createDiv({ cls: "astralsync-button-row" });
          const getUrlBtn = authBtnRow.createEl("button", { text: "Get login URL", cls: "mod-cta" });
          getUrlBtn.addEventListener("click", () => {
            void (async () => {
              if (!this.gd.clientId.trim()) {
                new Notice("Enter Google OAuth Client ID first.");
                return;
              }
              try {
                const pkce = await generatePkcePair();
                this.gdrivePkceVerifier = pkce.codeVerifier;
                const url = buildGoogleOAuthUrl({
                  clientId: this.gd.clientId.trim(),
                  redirectUri: this.gdriveRedirect,
                  codeChallenge: pkce.codeChallenge,
                  state: "astralsync",
                });
                await navigator.clipboard?.writeText(url).catch(() => undefined);
                window.open(url, "_blank");
                new Notice("Login URL opened and copied.");
              } catch (err) {
                new Notice(`Could not start login: ${err instanceof Error ? err.message : String(err)}`);
              }
            })();
          });

          const codeRow = box.createDiv({ cls: "astralsync-inline-controls astralsync-mt" });
          const codeIn = codeRow.createEl("input", {
            type: "text",
            value: this.gdriveAuthCode,
            cls: "astralsync-input-grow",
            attr: { placeholder: "Paste code or full callback URL" },
          });
          attachFocusScroll(codeIn);
          codeIn.addEventListener("input", () => (this.gdriveAuthCode = codeIn.value.trim()));
          const saveCodeBtn = codeRow.createEl("button", { text: "Save code" });
          saveCodeBtn.addEventListener("click", () => {
            void (async () => {
              const code = extractGoogleAuthCode(this.gdriveAuthCode);
              if (!code || !this.gdrivePkceVerifier) {
                new Notice("Tap Get login URL first, then paste the redirected URL or code.");
                return;
              }
              saveCodeBtn.disabled = true;
              try {
                const tokens = await exchangeGoogleOAuthCode(this.deps.http, {
                  clientId: this.gd.clientId.trim(),
                  clientSecret: this.gd.clientSecret.trim() || undefined,
                  code,
                  redirectUri: this.gdriveRedirect,
                  codeVerifier: this.gdrivePkceVerifier,
                });
                this.gd.accessToken = tokens.accessToken;
                if (tokens.refreshToken) this.gd.refreshToken = tokens.refreshToken;
                this.gd.tokenExpiresAt = tokens.expiresAt;
                this.gdriveAuthCode = "";
                new Notice("Google Drive signed in.");
                this.renderStep();
              } catch (err) {
                new Notice(`OAuth failed: ${err instanceof Error ? err.message : String(err)}`, 8000);
              } finally {
                saveCodeBtn.disabled = false;
              }
            })();
          });
        }
      }

      const nav = contentEl.createDiv({ cls: "astralsync-button-row" });
      const guideBtn = nav.createEl("button", { text: "Setup guide" });
      guideBtn.addEventListener("click", () => new GuideModal(this.app).open());
      const nextBtn = nav.createEl("button", { text: "Next", cls: "mod-cta" });
      nextBtn.addEventListener("click", () => {
        void (async () => {
          if (this.provider === "github") {
            if (!this.gh.token) {
              new Notice("Paste your token or sign in (or choose Local only).");
              return;
            }
            nextBtn.disabled = true;
            try {
              if (!this.gh.owner) await this.connectAndLoadGitHubRepos();
              if (!this.gh.repo) {
                new Notice("Pick an existing private repo or tap Create repo.");
                return;
              }
              const tempGh = new GitHubSyncProvider(() => ({
                ...this.gh,
                refreshToken: this.gh.refreshToken ?? "",
                tokenExpiresAt: this.gh.tokenExpiresAt ?? 0,
                connectedUser: this.gh.connectedUser ?? "",
                keepLastNCommits: this.keepLastNCommits,
                cooldownSeconds: 30,
              }), this.deps.http);
              try {
                const check = await tempGh.testConnection();
                if (check.canPush === false) {
                  new Notice(
                    "Your GitHub token does not have write access to this repo. Grant 'Contents: Read and write'.",
                    7000,
                  );
                  return;
                }
                if (check.defaultBranch) this.gh.branch = check.defaultBranch;
              } catch (err) {
                new Notice(
                  `Could not access repo ${this.gh.owner}/${this.gh.repo}: ${err instanceof Error ? err.message : String(err)}`,
                  7000,
                );
                return;
              }
              try {
                this.remoteVaultHeader = await tempGh.readVaultHeader();
                this.remoteExists = Boolean(this.remoteVaultHeader);
                this.restoreMode = this.remoteExists ? "full" : "none";
              } catch {
                // Empty or brand new repo is valid!
                this.remoteVaultHeader = null;
                this.remoteExists = false;
                this.restoreMode = "none";
              }
            } catch (err) {
              new Notice(
                `GitHub check failed: ${err instanceof Error ? err.message : String(err)}`,
                7000,
              );
              return;
            } finally {
              nextBtn.disabled = false;
            }
          } else if (this.provider === "gdrive") {
            if (!this.gd.clientId.trim()) {
              new Notice("Enter Google OAuth Client ID first (or choose Local only).");
              return;
            }
            if (!(this.gd.accessToken.trim() || this.gd.refreshToken.trim())) {
              new Notice("Sign in with Google Drive first (Get login URL, paste URL/code, Save code).");
              return;
            }
            nextBtn.disabled = true;
            try {
              const tempGd = new GoogleDriveSyncProvider(
                () => this.gd,
                async () => undefined,
                this.deps.http,
              );
              await tempGd.testConnection();
              try {
                this.remoteVaultHeader = await tempGd.readVaultHeader();
                this.remoteExists = Boolean(this.remoteVaultHeader);
                this.restoreMode = this.remoteExists ? "full" : "none";
              } catch {
                this.remoteVaultHeader = null;
                this.remoteExists = false;
                this.restoreMode = "none";
              }
            } catch (err) {
              new Notice(
                `Google Drive check failed: ${err instanceof Error ? err.message : String(err)}`,
                8000,
              );
              return;
            } finally {
              nextBtn.disabled = false;
            }
          } else {
            this.remoteVaultHeader = null;
            this.remoteExists = false;
            this.restoreMode = "none";
          }
          this.step = 2;
          this.renderStep();
        })();
      });
      return;
    }

    if (this.step === 2) {
      contentEl.createEl("h3", { text: "Choose backup protection" });

      const choiceRow = contentEl.createDiv({ cls: "astralsync-button-row" });
      const encBtn = choiceRow.createEl("button", {
        text: "Use encrypted backup",
        cls: this.encryptedBackup ? "mod-cta" : "",
      });
      encBtn.addEventListener("click", () => {
        this.encryptedBackup = true;
        this.renderStep();
      });
      const unencBtn = choiceRow.createEl("button", {
        text: "Not encrypted",
        cls: !this.encryptedBackup ? "mod-warning" : "astralsync-btn-danger-outline",
      });
      unencBtn.addEventListener("click", () => {
        this.encryptedBackup = false;
        this.mainPassword = "";
        this.renderStep();
      });

      if (!this.encryptedBackup) {
        const warn = contentEl.createDiv({ cls: "astralsync-warning-banner" });
        warn.setText(
          "Warning: Your backup will NOT be encrypted and there will be no master password on app open. You can still mark specific notes or folders as LOCKED anytime with a password.",
        );
        const nav = contentEl.createDiv({ cls: "astralsync-button-row" });
        const backBtn = nav.createEl("button", { text: "Back" });
        backBtn.addEventListener("click", () => {
          this.step = 1;
          this.renderStep();
        });
        const nextBtn = nav.createEl("button", { text: "Continue without encryption", cls: "mod-warning" });
        nextBtn.addEventListener("click", () => {
          this.mainPassword = "";
          this.step = 3;
          this.renderStep();
        });
        return;
      }

      if (this.remoteExists) {
        const remoteLabel =
          this.provider === "gdrive"
            ? `Google Drive (${driveFolderName(this.gd.folderName)})`
            : `${this.gh.owner}/${this.gh.repo}`;
        const detectedBox = contentEl.createDiv({ cls: "astralsync-warning-banner" });
        detectedBox.setText(
          `Existing encrypted vault detected in ${remoteLabel}. Enter your master password below to verify and choose what to restore (vault paths and workspace files are never restored).`,
        );

        const restoreRow = contentEl.createDiv({ cls: "astralsync-button-row" });
        for (const opt of [
          { id: "full" as const, label: "Restore full vault" },
          { id: "config-only" as const, label: "Themes, plugins & settings only" },
          { id: "none" as const, label: "Do not restore" },
        ]) {
          const rb = restoreRow.createEl("button", {
            text: opt.label,
            cls: this.restoreMode === opt.id ? "mod-cta" : "",
          });
          rb.addEventListener("click", () => {
            this.restoreMode = opt.id;
            this.renderStep();
          });
        }
      } else {
        contentEl.createEl("p", {
          text: "Set your master password for encrypted backup and optional manual vault locking. Setup never uploads files automatically.",
        });
      }

      const pw1 = contentEl.createEl("input", {
        type: "password",
        value: this.mainPassword,
        attr: { placeholder: "Master password", style: "width:100%; margin:6px 0;" },
      });
      attachFocusScroll(pw1);

      let pw2: HTMLInputElement | null = null;
      if (!this.remoteExists) {
        pw2 = contentEl.createEl("input", {
          type: "password",
          value: this.mainPassword,
          attr: { placeholder: "Confirm master password", style: "width:100%; margin:6px 0;" },
        });
        attachFocusScroll(pw2);
      }

      const warn = contentEl.createDiv({ cls: "astralsync-warning-banner" });
      warn.setText("Forgotten passwords cannot be recovered.");

      const nav = contentEl.createDiv({ cls: "astralsync-button-row" });
      const backBtn = nav.createEl("button", { text: "Back" });
      backBtn.addEventListener("click", () => {
        this.step = 1;
        this.renderStep();
      });
      const nextBtn = nav.createEl("button", { text: "Next", cls: "mod-cta" });
      nextBtn.addEventListener("click", () => {
        void (async () => {
          if (!pw1.value) {
            new Notice("Password cannot be empty.");
            return;
          }
          if (pw2 && pw1.value !== pw2.value) {
            new Notice("Passwords do not match.");
            return;
          }
          if (this.remoteExists && this.remoteVaultHeader) {
            nextBtn.disabled = true;
            nextBtn.setText("Verifying...");
            try {
              const testDek = await unlockSyncVaultHeader(this.remoteVaultHeader, pw1.value);
              zeroBytes(testDek);
            } catch {
              nextBtn.disabled = false;
              nextBtn.setText("Next");
              new Notice("Wrong master password for the detected vault.");
              return;
            }
            nextBtn.disabled = false;
            nextBtn.setText("Next");
          }
          this.mainPassword = pw1.value;
          this.step = 3;
          this.renderStep();
        })();
      });
      return;
    }

    // Step 3: Finish
    const ul = contentEl.createEl("ul");
    ul.createEl("li", { text: `Device: ${this.deviceName}` });
    ul.createEl("li", {
      text: `Sync: ${this.provider === "github" ? `GitHub (${this.gh.repo})` : this.provider === "gdrive" ? "Google Drive" : "Local only"}`,
    });
    ul.createEl("li", {
      text: `Backup encryption: ${this.encryptedBackup ? "Encrypted" : "Not encrypted (manual item locks still work)"}`,
    });
    if (this.remoteExists) {
      ul.createEl("li", {
        text: `Restore: ${this.restoreMode === "full" ? "Full vault (files, settings, themes, plugins)" : this.restoreMode === "config-only" ? "Themes, plugins & settings only" : "None (connect only)"}`,
      });
    } else {
      ul.createEl("li", { text: "Initial upload: Manual (tap Push on Home when ready)" });
    }
    ul.createEl("li", { text: `Commit history limit: ${this.keepLastNCommits}` });

    const progressWrap = contentEl.createDiv({ cls: "astralsync-progress-wrap" });
    progressWrap.hide();
    const progressBar = progressWrap.createDiv({ cls: "astralsync-progress-bar" });
    const progressFill = progressBar.createDiv({ cls: "astralsync-progress-fill" });
    const progressText = progressWrap.createDiv({ cls: "astralsync-progress-text" });
    const setProgress = (pct: number, step: string) => {
      progressWrap.show();
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      progressFill.setCssProps({ width: `${clamped}%` });
      progressText.setText(`${clamped}% - ${step}`);
    };

    const nav = contentEl.createDiv({ cls: "astralsync-button-row" });
    const backBtn = nav.createEl("button", { text: "Back" });
    backBtn.addEventListener("click", () => {
      this.step = 2;
      this.renderStep();
    });
    const finishBtn = nav.createEl("button", {
      text: this.remoteExists && this.restoreMode !== "none" ? "Restore & Finish" : "Finish",
      cls: "mod-cta",
    });
    finishBtn.addEventListener("click", () => {
      void (async () => {
        finishBtn.disabled = true;
        backBtn.disabled = true;
        setProgress(5, this.remoteExists && this.restoreMode !== "none" ? "Starting restore..." : "Starting setup...");
        try {
          await this.deps.onFinish(
            {
              provider: this.provider,
              deviceName: this.deviceName,
              github: this.gh,
              gdrive: this.gd,
              encryptedBackup: this.encryptedBackup,
              mainPassword: this.mainPassword,
              useSamePasswordForLocks: this.useSamePasswordForLocks,
              keepLastNCommits: this.keepLastNCommits,
              remoteExists: this.remoteExists,
              restoreMode: this.remoteExists ? this.restoreMode : "none",
            },
            setProgress,
          );
          this.mainPassword = "";
          this.close();
        } catch (err) {
          finishBtn.disabled = false;
          backBtn.disabled = false;
          progressWrap.hide();
          new Notice(`Setup failed: ${err instanceof Error ? err.message : String(err)}`, 8000);
        }
      })();
    });
  }

  override onClose(): void {
    this.mainPassword = "";
    this.contentEl.empty();
  }
}

export class LockPasswordModal extends Modal {
  private readonly titleText: string;
  private readonly subtitle: string;
  private readonly canUseMain: boolean;
  private readonly onSubmit: (result: { useMain: boolean; password: string } | null) => void;
  private resolved = false;

  constructor(
    app: App,
    opts: {
      title: string;
      subtitle: string;
      canUseMain: boolean;
      onSubmit: (result: { useMain: boolean; password: string } | null) => void;
    },
  ) {
    super(app);
    this.titleText = opts.title;
    this.subtitle = opts.subtitle;
    this.canUseMain = opts.canUseMain;
    this.onSubmit = opts.onSubmit;
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.titleText });
    contentEl.createEl("p", { text: this.subtitle });

    if (this.canUseMain) {
      const mainBtn = contentEl.createEl("button", {
        text: "Use main password",
        cls: "mod-cta",
        attr: { style: "width:100%; margin-bottom:10px;" },
      });
      mainBtn.addEventListener("click", () => {
        this.resolved = true;
        this.close();
        this.onSubmit({ useMain: true, password: "" });
      });
    }

    const pw1 = contentEl.createEl("input", {
      type: "password",
      attr: { placeholder: "Custom password", style: "width:100%; margin:6px 0;" },
    });
    attachFocusScroll(pw1);
    const pw2 = contentEl.createEl("input", {
      type: "password",
      attr: { placeholder: "Confirm custom password", style: "width:100%; margin:6px 0;" },
    });
    attachFocusScroll(pw2);

    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const okBtn = row.createEl("button", { text: "Use custom" });
    okBtn.addEventListener("click", () => {
      if (!pw1.value) {
        new Notice("Password cannot be empty.");
        return;
      }
      if (pw1.value !== pw2.value) {
        new Notice("Passwords do not match.");
        return;
      }
      this.resolved = true;
      this.close();
      this.onSubmit({ useMain: false, password: pw1.value });
    });
    const cancelBtn = row.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => {
      this.resolved = true;
      this.close();
      this.onSubmit(null);
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) this.onSubmit(null);
  }
}

/**
 * Full offline Setup & User Guide modal linked from the Setup Wizard,
 * AstralSync Home footer, and Settings.
 */
export class GuideModal extends Modal {
  override onOpen(): void {
    makeKeyboardSafeModal(this);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "AstralSync Setup & Guide" });

    contentEl.createEl("h3", { text: "1. GitHub Setup - Option A (Token / PAT)" });
    const patSteps = contentEl.createEl("ol");
    for (const s of [
      "Sign in to GitHub in your browser.",
      "Open Settings > Developer settings > Personal access tokens > Fine-grained tokens.",
      "Tap Generate new token, name it AstralSync, and set an expiration.",
      "If you want AstralSync to create the private repo for you: pick All repositories, then set Contents: Read and write AND Administration: Read and write (or Repository creation: Write if shown). In Setup, type a name and tap Create repo.",
      "If you already created an empty private repo yourself (narrower access): no repo-creation or Administration permission is needed. Pick Only select repositories, choose your repo, and set only Contents: Read and write.",
      "Generate and copy the token, paste it into AstralSync, and tap Load my repos. Your username is detected automatically. Tokens are stored encrypted in Obsidian Keychain (not data.json).",
      "Select your private repo from the list. Setup never uploads automatically; tap Push on Home when ready (empty repos initialize automatically during Push; if GitHub returns 404, verify 'Contents: Read and write' access or enable 'Add a README file' when creating the repo).",
    ]) {
      patSteps.createEl("li", { text: s });
    }

    contentEl.createEl("h3", { text: "2. GitHub Setup - Option B (GitHub App Login)" });
    const appSteps = contentEl.createEl("ol");
    for (const s of [
      "Open GitHub Settings > Developer settings > GitHub Apps > New GitHub App.",
      "Disable Webhook, check Enable Device Flow, and set Repository permission Contents to Read and write.",
      "Create the app, copy its Client ID (no client secret needed).",
      "Install the app on Only select repositories and choose your private sync repo.",
      "In AstralSync, pick GitHub App Login, paste Client ID, tap Sign in, and enter the one-time code in GitHub.",
    ]) {
      appSteps.createEl("li", { text: s });
    }

    contentEl.createEl("h3", { text: "3. Google Drive Setup (Optional)" });
    const gdSteps = contentEl.createEl("ol");
    for (const s of [
      "Open console.cloud.google.com and create a project (for example, AstralSync).",
      "Open APIs & Services > Library, search Google Drive API, and click Enable.",
      "Configure Google Auth Platform / OAuth consent screen: pick External, fill in App name and emails, add ONLY the https://www.googleapis.com/auth/drive.file scope, and add your Gmail under Audience / Test users (note: apps left in Testing mode expire tokens after 7 days).",
      "Open Credentials / Clients > Create OAuth client ID. Pick Web application and add Authorized redirect URI http://127.0.0.1:53682/callback (or pick Desktop app). Copy both the Client ID and Client Secret.",
      "In AstralSync Setup (or Settings > Google Drive), paste Client ID and Client Secret, tap Get login URL, sign in (if warned unverified app, tap Advanced > Continue — it is your own project), and approve drive.file.",
      "The browser redirects to http://127.0.0.1:53682/callback?code=... and shows site cannot be reached (normal). Copy the FULL URL from the address bar, paste it into AstralSync, and tap Save code / Save.",
      "Use the same OAuth Client ID on all devices and do NOT create AstralSyncVault manually (drive.file only sees files created by that Client ID). Files inside AstralSyncVault are flat opaque files (no subfolders). Tap Sync on Home for the first upload.",
    ]) {
      gdSteps.createEl("li", { text: s });
    }

    contentEl.createEl("h3", { text: "4. Local File and Folder Names" });
    contentEl.createEl("p", {
      text: "Remote filenames on GitHub and Google Drive are encrypted as random IDs. Locally on your device, AstralSync encrypts file contents only so Obsidian links and backlinks stay valid. Because local names are not hidden on disk, use neutral names for sensitive notes and folders (for example, Entry-001 or Folder-A).",
    });

    contentEl.createEl("h3", { text: "5. Passwords, Push, Pull & Recovery" });
    const tips = contentEl.createEl("ul");
    for (const t of [
      "Best for journaling, small private notes, and multiple smaller vaults. For large projects, use Windows/PC only because phones take longer to encrypt and decrypt.",
      "Keeping the vault unlocked locally is fast. Only tapping Lock encrypts notes and attachments on disk (never Obsidian settings, themes, or plugins).",
      "The master password page appears on launch only when the vault is locked, or if you enable the optional screen-lock toggle in Settings. It cannot be closed: enter the master password to continue.",
      "AstralSync Home does not open on launch unless you enable Open Home on startup in Settings.",
      "Remote sync backs up notes, attachments, settings, themes, snippets, and other plugins (excluding AstralSync data/tokens, workspace files, caches, and vault paths). First-time Setup can restore the full vault or only themes, plugins, and settings.",
      "Initial uploads group files up to 7 MiB into 7-8 MiB encrypted blocks and split larger files into segments. Later Push runs upload only new or changed files.",
      "Default file size limit is 15 MiB for mobile (Android/iOS) and low-RAM safety (overridable 1-200 MiB in Settings on Desktop). Oversized files are skipped with a warning and never uploaded unencrypted.",
      "Encrypted files cannot be decrypted without their password. There is no reset or recovery key, so store your password safely.",
      "Export .asexport backups regularly and use scripts/offline-decrypt.mjs (including --extract-pack) for offline recovery. Both still need your password.",
      "Do not run another sync service (iCloud, Dropbox, Syncthing, Obsidian Sync, Git) on the same vault.",
    ]) {
      tips.createEl("li", { text: t });
    }

    const row = contentEl.createDiv({ cls: "astralsync-button-row" });
    const closeBtn = row.createEl("button", { text: "Close", cls: "mod-cta" });
    closeBtn.addEventListener("click", () => this.close());
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export interface SecondaryBackupSetupDeps {
  http: HttpClient;
  provider: "github" | "gdrive";
  github: SetupWizardDeps["github"] & {
    refreshToken?: string;
    tokenExpiresAt?: number;
    connectedUser?: string;
    keepLastNCommits: number;
  };
  gdrive: SetupWizardDeps["gdrive"];
  onSave: (result: {
    provider: "github" | "gdrive";
    github?: SecondaryBackupSetupDeps["github"];
    gdrive?: SecondaryBackupSetupDeps["gdrive"];
  }) => Promise<void>;
  onCancel: () => Promise<void>;
}

/**
 * Focused single-provider setup wizard opened immediately when a user selects
 * a secondary backup provider in Settings. Never alters primary sync settings,
 * encryption mode, master password, or local vault files.
 */
export class SecondaryBackupSetupModal extends Modal {
  private readonly deps: SecondaryBackupSetupDeps;
  private gh: SecondaryBackupSetupDeps["github"];
  private repos: Array<{ name: string; owner: string; fullName: string; defaultBranch: string }> = [];
  private newRepoName = "astralsync-backup";
  private gd: SecondaryBackupSetupDeps["gdrive"];
  private gdrivePkceVerifier = "";
  private gdriveAuthCode = "";
  private readonly gdriveRedirect = "http://127.0.0.1:53682/callback";
  private saved = false;

  constructor(app: App, deps: SecondaryBackupSetupDeps) {
    super(app);
    this.deps = deps;
    this.gh = { ...deps.github, branch: deps.github.branch || "main" };
    this.gd = { ...deps.gdrive };
  }

  override onOpen(): void {
    makeKeyboardSafeModal(this);
    this.render();
  }

  private makeTempGitHub(): GitHubSyncProvider {
    return new GitHubSyncProvider(
      () => ({
        ...this.gh,
        refreshToken: this.gh.refreshToken ?? "",
        tokenExpiresAt: this.gh.tokenExpiresAt ?? 0,
        connectedUser: this.gh.connectedUser ?? "",
        keepLastNCommits: this.gh.keepLastNCommits,
        cooldownSeconds: 30,
      }),
      this.deps.http,
    );
  }

  private async loadGitHubRepos(): Promise<void> {
    const info = await this.makeTempGitHub().fetchUserAndRepos();
    this.gh.connectedUser = info.login;
    this.gh.owner = info.login;
    this.repos = info.repos;
    if (!this.gh.repo && info.repos.length > 0) {
      this.gh.owner = info.repos[0].owner;
      this.gh.repo = info.repos[0].name;
      this.gh.branch = info.repos[0].defaultBranch;
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    const label = this.deps.provider === "github" ? "GitHub" : "Google Drive";
    contentEl.createEl("h2", { text: `Backup setup: ${label}` });
    contentEl.createDiv({
      cls: "astralsync-helper-text",
      text: "One-way backup target pushed automatically after each primary Push/Sync. Your primary provider and master password stay unchanged.",
    });

    const box = contentEl.createDiv({ cls: "astralsync-group astralsync-mt" });

    if (this.deps.provider === "github") {
      const mRow = box.createDiv({ cls: "astralsync-button-row" });
      for (const m of [
        { id: "pat" as const, label: "Token (PAT)" },
        { id: "device-flow" as const, label: "GitHub App Login" },
      ]) {
        const mb = mRow.createEl("button", {
          text: m.label,
          cls: this.gh.authMethod === m.id ? "mod-cta" : "",
        });
        mb.addEventListener("click", () => {
          this.gh.authMethod = m.id;
          this.render();
        });
      }

      if (this.gh.authMethod === "pat") {
        const tokIn = box.createEl("input", {
          type: "password",
          value: this.gh.token,
          cls: "astralsync-input-full",
          attr: { placeholder: "Paste GitHub token" },
        });
        attachFocusScroll(tokIn);
        tokIn.addEventListener("input", () => (this.gh.token = tokIn.value.trim()));
        const connBtn = box.createEl("button", { text: "Load my repos" });
        connBtn.addEventListener("click", () => {
          void (async () => {
            if (!this.gh.token) {
              new Notice("Paste your token first.");
              return;
            }
            connBtn.disabled = true;
            try {
              await this.loadGitHubRepos();
              new Notice(`Connected as @${this.gh.connectedUser}.`);
              this.render();
            } catch (err) {
              new Notice(`Error: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              connBtn.disabled = false;
            }
          })();
        });
      } else {
        const cidIn = box.createEl("input", {
          type: "text",
          value: this.gh.clientId,
          cls: "astralsync-input-full",
          attr: { placeholder: "GitHub App Client ID" },
        });
        attachFocusScroll(cidIn);
        cidIn.addEventListener("input", () => (this.gh.clientId = cidIn.value.trim()));
        const signBtn = box.createEl("button", {
          text: this.gh.token ? "Signed in" : "Sign in with GitHub",
          cls: "mod-cta",
        });
        signBtn.addEventListener("click", () => {
          if (!this.gh.clientId) {
            new Notice("Enter Client ID first.");
            return;
          }
          new GitHubDeviceLoginModal(this.app, {
            http: this.deps.http,
            clientId: this.gh.clientId,
            onAuthorized: async (tokens) => {
              this.gh.token = tokens.accessToken;
              this.gh.refreshToken = tokens.refreshToken;
              this.gh.tokenExpiresAt = tokens.expiresAt;
              try {
                await this.loadGitHubRepos();
              } catch {
                // repo selector still works
              }
              this.render();
            },
          }).open();
        });
      }

      if (this.gh.token) {
        if (this.repos.length > 0) {
          box.createEl("label", {
            text: "Select private backup repo",
            cls: "astralsync-helper-text",
          });
          const sel = box.createEl("select", { cls: "astralsync-input-full" });
          for (const r of this.repos) {
            const opt = sel.createEl("option", { value: r.fullName, text: r.fullName });
            if (r.owner === this.gh.owner && r.name === this.gh.repo) opt.selected = true;
          }
          sel.addEventListener("change", () => {
            const picked = this.repos.find((r) => r.fullName === sel.value);
            if (picked) {
              this.gh.owner = picked.owner;
              this.gh.repo = picked.name;
              this.gh.branch = picked.defaultBranch;
            }
          });
        } else if (this.gh.repo) {
          box.createDiv({
            cls: "astralsync-helper-text",
            text: `Current repo: ${this.gh.owner ? `${this.gh.owner}/` : ""}${this.gh.repo}`,
          });
        }

        const newRepoRow = box.createDiv({ cls: "astralsync-inline-controls astralsync-mt" });
        const newRepoIn = newRepoRow.createEl("input", {
          type: "text",
          value: this.newRepoName,
          cls: "astralsync-input-grow",
          attr: { placeholder: "Or create new private backup repo" },
        });
        attachFocusScroll(newRepoIn);
        newRepoIn.addEventListener("input", () => (this.newRepoName = newRepoIn.value.trim()));
        const createBtn = newRepoRow.createEl("button", { text: "Create repo" });
        createBtn.addEventListener("click", () => {
          void (async () => {
            createBtn.disabled = true;
            try {
              const created = await this.makeTempGitHub().createPrivateRepo(
                this.newRepoName || "astralsync-backup",
              );
              this.gh.owner = created.owner;
              this.gh.repo = created.repo;
              this.gh.branch = created.branch;
              this.repos = [
                {
                  name: created.repo,
                  owner: created.owner,
                  fullName: `${created.owner}/${created.repo}`,
                  defaultBranch: created.branch,
                },
                ...this.repos,
              ];
              new Notice(`Created ${this.gh.owner}/${this.gh.repo}.`);
              this.render();
            } catch (err) {
              new Notice(`Create failed: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              createBtn.disabled = false;
            }
          })();
        });
      }
    } else {
      const cidIn = box.createEl("input", {
        type: "text",
        value: this.gd.clientId,
        cls: "astralsync-input-full",
        attr: { placeholder: "Google OAuth Client ID (...apps.googleusercontent.com)" },
      });
      attachFocusScroll(cidIn);
      cidIn.addEventListener("input", () => (this.gd.clientId = cidIn.value.trim()));

      const secIn = box.createEl("input", {
        type: "password",
        value: this.gd.clientSecret,
        cls: "astralsync-input-full",
        attr: { placeholder: "Google OAuth Client Secret (required for Desktop clients)" },
      });
      attachFocusScroll(secIn);
      secIn.addEventListener("input", () => (this.gd.clientSecret = secIn.value.trim()));

      const isConnected = Boolean(this.gd.accessToken.trim() || this.gd.refreshToken.trim());
      if (isConnected) renderDriveFolderField(box, this.gd);
      if (isConnected) {
        box.createDiv({
          cls: "astralsync-helper-text",
          text: "Signed in to Google Drive. Tap Save & verify to finish.",
        });
        const discBtn = box.createEl("button", { text: "Disconnect Google Drive" });
        discBtn.addEventListener("click", () => {
          this.gd.accessToken = "";
          this.gd.refreshToken = "";
          this.gd.tokenExpiresAt = 0;
          this.gd.rootFolderId = "";
          this.gd.startPageToken = "";
          this.render();
        });
      } else {
        box.createDiv({
          cls: "astralsync-helper-text",
          text: "Tap Get login URL, sign in, copy the full redirected URL (even if the browser says site cannot be reached), paste it below, and tap Save code.",
        });
        const authBtnRow = box.createDiv({ cls: "astralsync-button-row" });
        const getUrlBtn = authBtnRow.createEl("button", { text: "Get login URL", cls: "mod-cta" });
        getUrlBtn.addEventListener("click", () => {
          void (async () => {
            if (!this.gd.clientId.trim()) {
              new Notice("Enter Google OAuth Client ID first.");
              return;
            }
            getUrlBtn.disabled = true;
            try {
              const pkce = await generatePkcePair();
              this.gdrivePkceVerifier = pkce.codeVerifier;
              const url = buildGoogleOAuthUrl({
                clientId: this.gd.clientId.trim(),
                redirectUri: this.gdriveRedirect,
                codeChallenge: pkce.codeChallenge,
                state: "astralsync",
              });
              await navigator.clipboard?.writeText(url).catch(() => undefined);
              window.open(url, "_blank");
              new Notice("Login URL opened and copied.");
            } catch (err) {
              new Notice(`Could not start login: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              getUrlBtn.disabled = false;
            }
          })();
        });

        const codeRow = box.createDiv({ cls: "astralsync-inline-controls astralsync-mt" });
        const codeIn = codeRow.createEl("input", {
          type: "text",
          value: this.gdriveAuthCode,
          cls: "astralsync-input-grow",
          attr: { placeholder: "Paste code or full callback URL" },
        });
        attachFocusScroll(codeIn);
        codeIn.addEventListener("input", () => (this.gdriveAuthCode = codeIn.value.trim()));
        const saveCodeBtn = codeRow.createEl("button", { text: "Save code" });
        saveCodeBtn.addEventListener("click", () => {
          void (async () => {
            const code = extractGoogleAuthCode(this.gdriveAuthCode);
            if (!code || !this.gdrivePkceVerifier) {
              new Notice("Tap Get login URL first, then paste the redirected URL or code.");
              return;
            }
            saveCodeBtn.disabled = true;
            try {
              const tokens = await exchangeGoogleOAuthCode(this.deps.http, {
                clientId: this.gd.clientId.trim(),
                clientSecret: this.gd.clientSecret.trim() || undefined,
                code,
                redirectUri: this.gdriveRedirect,
                codeVerifier: this.gdrivePkceVerifier,
              });
              this.gd.accessToken = tokens.accessToken;
              if (tokens.refreshToken) this.gd.refreshToken = tokens.refreshToken;
              this.gd.tokenExpiresAt = tokens.expiresAt;
              this.gdriveAuthCode = "";
              new Notice("Google Drive signed in.");
              this.render();
            } catch (err) {
              new Notice(`OAuth failed: ${err instanceof Error ? err.message : String(err)}`, 8000);
            } finally {
              saveCodeBtn.disabled = false;
            }
          })();
        });
      }
    }

    const nav = contentEl.createDiv({ cls: "astralsync-button-row" });
    const guideBtn = nav.createEl("button", { text: "Setup guide" });
    guideBtn.addEventListener("click", () => new GuideModal(this.app).open());
    const cancelBtn = nav.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());
    const saveBtn = nav.createEl("button", { text: "Save & verify", cls: "mod-cta" });
    saveBtn.addEventListener("click", () => {
      void (async () => {
        if (saveBtn.disabled) return;
        saveBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          if (this.deps.provider === "github") {
            if (!this.gh.token.trim()) {
              new Notice("Paste your GitHub token or sign in first.");
              return;
            }
            if (!this.gh.owner) await this.loadGitHubRepos();
            if (!this.gh.repo) {
              new Notice("Pick an existing private repo or tap Create repo.");
              return;
            }
            const check = await this.makeTempGitHub().testConnection();
            if (check.canPush === false) {
              new Notice(
                "Your GitHub token does not have write access to this repo. Grant 'Contents: Read and write'.",
                7000,
              );
              return;
            }
            if (check.defaultBranch) this.gh.branch = check.defaultBranch;
            await this.deps.onSave({ provider: "github", github: this.gh });
          } else {
            if (!this.gd.clientId.trim()) {
              new Notice("Enter Google OAuth Client ID first.");
              return;
            }
            if (!(this.gd.accessToken.trim() || this.gd.refreshToken.trim())) {
              new Notice("Sign in with Google Drive first (Get login URL, paste URL/code, Save code).");
              return;
            }
            const tempGd = new GoogleDriveSyncProvider(
              () => this.gd,
              async () => undefined,
              this.deps.http,
            );
            await tempGd.testConnection();
            await this.deps.onSave({ provider: "gdrive", gdrive: this.gd });
          }
          this.saved = true;
          this.close();
        } catch (err) {
          new Notice(`Verification failed: ${err instanceof Error ? err.message : String(err)}`, 8000);
        } finally {
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
        }
      })();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.saved) {
      void this.deps.onCancel();
    }
  }
}
