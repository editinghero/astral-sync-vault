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

/**
 * Pure full-screen startup overlay (does NOT extend Obsidian's Modal class,
 * so no close/X button is ever created or rendered anywhere).
 *
 * Step 1 (when encrypted backup is enabled): Master password -> Next.
 *   Unlocks sync key and holds the master password in session memory so push/pull
 *   and device locking/unlocking share the same flow (3 wrong tries -> 60s wait).
 * Step 2 (same full-screen overlay, no close button): Choose Edit, Pull, or Read-only.
 */
export class BootGateOverlay {
  private readonly getHeader: () => BootGateHeader | null;
  private readonly getLockoutState: () => BootLockoutState;
  private readonly saveLockoutState: (next: BootLockoutState) => Promise<void>;
  private readonly onComplete: (result: { password: string; mode: StartupMode }) => void;

  private rootEl: HTMLElement | null = null;
  private guardObserver: MutationObserver | null = null;
  private countdownTimer: number | null = null;
  private keyGuard: ((ev: KeyboardEvent) => void) | null = null;
  private step: "password" | "mode" = "password";
  private verifiedPassword = "";
  private showModeStep = true;
  private active = false;

  constructor(opts: {
    getHeader: () => BootGateHeader | null;
    getLockoutState: () => BootLockoutState;
    saveLockoutState: (next: BootLockoutState) => Promise<void>;
    onComplete: (result: { password: string; mode: StartupMode }) => void;
  }) {
    this.getHeader = opts.getHeader;
    this.getLockoutState = opts.getLockoutState;
    this.saveLockoutState = opts.saveLockoutState;
    this.onComplete = opts.onComplete;
  }

  isLocked(): boolean {
    return this.active;
  }

  show(opts?: { requirePassword?: boolean; showModeStep?: boolean }): void {
    const needPw = opts?.requirePassword ?? Boolean(this.getHeader());
    this.showModeStep = opts?.showModeStep ?? true;
    this.verifiedPassword = "";
    this.step = needPw ? "password" : "mode";
    this.active = true;
    this.hideAppBehind(true);
    this.mountDom();
    this.installTamperGuard();
  }

  destroy(): void {
    this.active = false;
    this.verifiedPassword = "";
    this.clearTimersAndGuards();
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
    card.createEl("h2", { text: "AstralSync" });
    card.createEl("p", {
      cls: "astralsync-action-desc",
      text: "Enter your master password to continue.",
    });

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

    const status = card.createDiv({ cls: "astralsync-boot-status" });
    const nextBtn = card.createEl("button", {
      cls: "mod-cta astralsync-boot-btn",
      text: "Next",
      attr: { type: "button" },
    });

    const refreshLockoutUi = () => {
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
      } else if (!status.textContent.startsWith("Verifying")) {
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
      if (!this.active || this.step !== "password") return;
      if (refreshLockoutUi()) return;
      const pw = input.value;
      if (!pw) {
        status.textContent = "Enter your master password.";
        return;
      }
      const header = this.getHeader();
      if (!header) {
        this.finishWith(pw, "edit");
        return;
      }
      input.disabled = true;
      nextBtn.disabled = true;
      status.textContent = "Verifying...";

      const ok = await verifyBootGatePassword(header, pw);
      if (ok) {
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

      input.value = "";
      const st = this.getLockoutState();
      const res = recordBootFailure(st, Date.now());
      await this.saveLockoutState(res.next);
      if (res.lockedOut) {
        status.textContent = "Too many wrong attempts. Locked for 60s.";
      } else {
        status.textContent = `Wrong password. ${res.attemptsLeft} attempt(s) left.`;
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
    card.createEl("h2", { text: "Choose mode" });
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
