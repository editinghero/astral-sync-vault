import type { BootGateHeader, StartupMode } from "../types";
import { verifyBootGatePassword } from "../crypto/envelope";

export const BOOT_MAX_ATTEMPTS = 3;
export const BOOT_LOCKOUT_MS = 60_000;

export interface BootLockoutState {
  failedAttempts: number;
  lockoutUntil: number;
}

export function recordBootFailure(
  state: BootLockoutState,
  nowMs: number,
): { next: BootLockoutState; lockedOut: boolean; attemptsLeft: number } {
  const baseAttempts =
    state.lockoutUntil > 0 && nowMs >= state.lockoutUntil ? 0 : state.failedAttempts;
  const nextAttempts = baseAttempts + 1;
  if (nextAttempts >= BOOT_MAX_ATTEMPTS) {
    return {
      next: { failedAttempts: 0, lockoutUntil: nowMs + BOOT_LOCKOUT_MS },
      lockedOut: true,
      attemptsLeft: 0,
    };
  }
  return {
    next: { failedAttempts: nextAttempts, lockoutUntil: 0 },
    lockedOut: false,
    attemptsLeft: BOOT_MAX_ATTEMPTS - nextAttempts,
  };
}

export function getBootRemainingLockMs(state: BootLockoutState, nowMs: number): number {
  return Math.max(0, state.lockoutUntil - nowMs);
}

export interface BootGateUnlockResult {
  ok: boolean;
  error?: string;
}

/**
 * Full-screen master password & mode page.
 *
 * The password step cannot be closed or dismissed: the only way past it is the
 * master password. When unlocking, a live progress bar is displayed inside the
 * card while vault-locked files are decrypted.
 */
export class BootGateOverlay {
  private readonly getHeader: () => BootGateHeader | null;
  private readonly getLockoutState: () => BootLockoutState;
  private readonly saveLockoutState: (next: BootLockoutState) => Promise<void>;
  private readonly onVerifyAndUnlock?: (
    password: string,
    onProgress: (pct: number, step: string) => void,
  ) => Promise<BootGateUnlockResult>;
  private readonly onComplete: (result: { password: string; mode: StartupMode }) => void;
  private readonly isDataEncrypted?: () => boolean;
  private readonly blockHotkeys?: () => () => void;
  private restoreHotkeys: (() => void) | null = null;

  private rootEl: HTMLElement | null = null;
  private guardObserver: MutationObserver | null = null;
  private countdownTimer: number | null = null;
  private keyGuard: ((ev: KeyboardEvent) => void) | null = null;
  private step: "password" | "mode" = "password";
  private verifiedPassword = "";
  private showModeStep = true;
  private active = false;
  private unlockInProgress = false;

  constructor(opts: {
    getHeader: () => BootGateHeader | null;
    getLockoutState: () => BootLockoutState;
    saveLockoutState: (next: BootLockoutState) => Promise<void>;
    onVerifyAndUnlock?: (
      password: string,
      onProgress: (pct: number, step: string) => void,
    ) => Promise<BootGateUnlockResult>;
    onComplete: (result: { password: string; mode: StartupMode }) => void;
    isDataEncrypted?: () => boolean;
    blockHotkeys?: () => () => void;
  }) {
    this.getHeader = opts.getHeader;
    this.getLockoutState = opts.getLockoutState;
    this.saveLockoutState = opts.saveLockoutState;
    this.onVerifyAndUnlock = opts.onVerifyAndUnlock;
    this.onComplete = opts.onComplete;
    this.isDataEncrypted = opts.isDataEncrypted;
    this.blockHotkeys = opts.blockHotkeys;
  }

  isLocked(): boolean {
    return this.active;
  }

  show(opts?: { requirePassword?: boolean; showModeStep?: boolean }): void {
    const needPw = opts?.requirePassword ?? Boolean(this.getHeader());
    this.showModeStep = opts?.showModeStep ?? true;
    this.verifiedPassword = "";
    this.unlockInProgress = false;
    this.step = needPw ? "password" : "mode";
    this.active = true;
    this.hideAppBehind(true);
    this.restoreHotkeys?.();
    this.restoreHotkeys = this.blockHotkeys?.() ?? null;
    this.mountDom();
    this.installTamperGuard();
  }

  destroy(): void {
    this.active = false;
    this.unlockInProgress = false;
    this.verifiedPassword = "";
    this.clearTimersAndGuards();
    this.restoreHotkeys?.();
    this.restoreHotkeys = null;
    if (this.rootEl) {
      this.rootEl.remove();
      this.rootEl = null;
    }
    this.hideAppBehind(false);
  }

  private hideAppBehind(hidden: boolean): void {
    const appEl = document.querySelector<HTMLElement>(".app-container");
    if (!appEl) return;
    appEl.classList.toggle("astralsync-app-hidden", hidden);
    if (hidden) {
      appEl.setAttribute("aria-hidden", "true");
      (appEl as HTMLElement & { inert?: boolean }).inert = true;
    } else {
      appEl.removeAttribute("aria-hidden");
      (appEl as HTMLElement & { inert?: boolean }).inert = false;
    }
  }

  private clearTimersAndGuards(): void {
    if (this.countdownTimer !== null) {
      window.clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    if (this.guardObserver) {
      this.guardObserver.disconnect();
      this.guardObserver = null;
    }
    if (this.keyGuard) {
      document.removeEventListener("keydown", this.keyGuard, true);
      this.keyGuard = null;
    }
  }

  private installTamperGuard(): void {
    if (!this.guardObserver) {
      this.guardObserver = new MutationObserver(() => {
        if (!this.active) return;
        const present = this.rootEl && document.body.contains(this.rootEl);
        if (!present) {
          this.mountDom();
        }
        this.hideAppBehind(true);
      });
      this.guardObserver.observe(document.body, {
        childList: true,
        subtree: false,
        attributes: true,
      });
    }
    if (!this.keyGuard) {
      this.keyGuard = (ev: KeyboardEvent) => {
        if (!this.active) return;
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          // The password step swallows Escape; the mode picker treats it as "Edit".
          if (this.step === "mode") {
            this.finishWith(this.verifiedPassword, "edit");
          }
        }
      };
      document.addEventListener("keydown", this.keyGuard, true);
    }
  }

  private mountDom(): void {
    if (this.countdownTimer !== null) {
      window.clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    if (this.rootEl) this.rootEl.remove();

    const root = document.body.createDiv({
      cls: "astralsync-boot-gate",
      attr: {
        role: "dialog",
        "aria-modal": "true",
      },
    });
    const card = root.createDiv({ cls: "astralsync-boot-card" });

    if (this.step === "password") {
      this.renderPasswordStep(card);
    } else {
      this.renderModeStep(card);
    }

    this.rootEl = root;
  }

  private renderPasswordStep(card: HTMLElement): void {
    const headerRow = card.createDiv({ cls: "astralsync-boot-header" });
    headerRow.createEl("h2", { text: "AstralSync" });

    if (this.isDataEncrypted?.()) {
      card.createEl("p", {
        cls: "astralsync-action-desc",
        text: "Your data is encrypted. Enter your master password to decrypt and unlock it.",
      });
    }

    const input = card.createEl("input", {
      type: "password",
      cls: "astralsync-boot-input",
      attr: {
        placeholder: "Master password",
        autocomplete: "off",
      },
    });
    input.addEventListener("focus", () => {
      window.setTimeout(() => {
        try {
          input.scrollIntoView({ block: "center", behavior: "smooth" });
        } catch {
          // ignore
        }
      }, 220);
    });

    const progressWrap = card.createDiv({ cls: "astralsync-progress-wrap" });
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

    const status = card.createDiv({ cls: "astralsync-boot-status" });
    const nextBtn = card.createEl("button", {
      cls: "mod-cta astralsync-boot-btn",
      text: "Unlock",
      attr: { type: "button" },
    });

    const refreshLockoutUi = () => {
      if (this.unlockInProgress) return true;
      const st = this.getLockoutState();
      const remMs = getBootRemainingLockMs(st, Date.now());
      if (remMs > 0) {
        const secs = Math.ceil(remMs / 1000);
        input.disabled = true;
        nextBtn.disabled = true;
        status.textContent = `Too many wrong attempts. Try again in ${secs}s.`;
        return true;
      }
      input.disabled = false;
      nextBtn.disabled = false;
      const used = st.lockoutUntil > 0 ? 0 : st.failedAttempts;
      if (used > 0) {
        status.textContent = `Wrong password. ${BOOT_MAX_ATTEMPTS - used} attempt(s) left.`;
      } else if (!status.textContent.startsWith("Verifying") && !status.textContent.startsWith("Wrong")) {
        status.textContent = "";
      }
      return false;
    };

    refreshLockoutUi();
    this.countdownTimer = window.setInterval(() => {
      if (!this.active || this.step !== "password") return;
      refreshLockoutUi();
    }, 500);

    const attemptNext = async () => {
      if (!this.active || this.step !== "password" || this.unlockInProgress) return;
      if (refreshLockoutUi()) return;
      const pw = input.value;
      if (!pw) {
        status.textContent = "Enter your master password.";
        return;
      }

      this.unlockInProgress = true;
      input.disabled = true;
      nextBtn.disabled = true;
      status.textContent = "";
      setProgress(5, "Verifying master password (Argon2id)...");

      let ok = false;
      let errMsg = "";
      try {
        if (this.onVerifyAndUnlock) {
          const res = await this.onVerifyAndUnlock(pw, setProgress);
          ok = res.ok;
          errMsg = res.error ?? "";
        } else {
          const header = this.getHeader();
          if (!header) {
            ok = true;
          } else {
            ok = await verifyBootGatePassword(header, pw);
          }
          if (ok) setProgress(100, "Unlocked");
        }
      } catch (err) {
        ok = false;
        errMsg = err instanceof Error ? err.message : String(err);
      }

      if (ok) {
        this.unlockInProgress = false;
        await this.saveLockoutState({ failedAttempts: 0, lockoutUntil: 0 });
        this.verifiedPassword = pw;
        if (this.showModeStep) {
          this.step = "mode";
          this.mountDom();
        } else {
          this.finishWith(pw, "edit");
        }
        return;
      }

      this.unlockInProgress = false;
      progressWrap.hide();
      input.value = "";
      const st = this.getLockoutState();
      const res = recordBootFailure(st, Date.now());
      await this.saveLockoutState(res.next);
      if (res.lockedOut) {
        status.textContent = "Too many wrong attempts. Locked for 60s.";
      } else {
        status.textContent = errMsg
          ? `${errMsg} (${res.attemptsLeft} attempt(s) left.)`
          : `Wrong password. ${res.attemptsLeft} attempt(s) left.`;
        input.disabled = false;
        nextBtn.disabled = false;
        input.focus();
      }
    };

    nextBtn.addEventListener("click", () => void attemptNext());
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void attemptNext();
    });

    window.setTimeout(() => {
      if (!input.disabled) input.focus();
    }, 80);
  }

  private renderModeStep(card: HTMLElement): void {
    const headerRow = card.createDiv({ cls: "astralsync-boot-header" });
    headerRow.createEl("h2", { text: "Choose mode" });
    const closeBtn = headerRow.createEl("button", {
      cls: "astralsync-boot-close-btn",
      text: "Close",
      attr: { type: "button", "aria-label": "Close mode picker" },
    });
    closeBtn.addEventListener("click", () => this.finishWith(this.verifiedPassword, "edit"));
    const list = card.createDiv({ cls: "astralsync-startup-list" });

    const modes: Array<{ mode: StartupMode; title: string; desc: string; cta?: boolean }> = [
      {
        mode: "edit",
        title: "Edit",
        desc: "Normal editing mode.",
        cta: true,
      },
      {
        mode: "pull",
        title: "Pull",
        desc: "Pull if you have a server backup or another device linked.",
      },
      {
        mode: "read-only",
        title: "Read-only",
        desc: "View notes only. Editing is blocked.",
      },
    ];

    for (const m of modes) {
      const row = list.createDiv({ cls: "astralsync-startup-item" });
      const textWrap = row.createDiv({ cls: "astralsync-startup-item-text" });
      textWrap.createEl("strong", { text: m.title });
      textWrap.createDiv({ cls: "astralsync-startup-item-desc", text: m.desc });

      const btn = row.createEl("button", {
        text: m.title,
        cls: m.cta ? "mod-cta" : undefined,
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => {
        this.finishWith(this.verifiedPassword, m.mode);
      });
    }
  }

  private finishWith(password: string, mode: StartupMode): void {
    this.destroy();
    this.onComplete({ password, mode });
  }
}
