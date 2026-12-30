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
    const appEl = document.querySelector(".app-container") as HTMLElement | null;
    if (!appEl) return;
    if (hidden) {
      appEl.style.visibility = "hidden";
      appEl.setAttribute("aria-hidden", "true");
      (appEl as unknown as { inert?: boolean }).inert = true;
    } else {
      appEl.style.visibility = "";
      appEl.removeAttribute("aria-hidden");
      (appEl as unknown as { inert?: boolean }).inert = false;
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

    const root = document.createElement("div");
    root.className = "astralsync-boot-gate";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");

    const card = document.createElement("div");
    card.className = "astralsync-boot-card";

    if (this.step === "password") {
      this.renderPasswordStep(card);
    } else {
      this.renderModeStep(card);
    }

    root.appendChild(card);
    document.body.appendChild(root);
    this.rootEl = root;
  }

  private renderPasswordStep(card: HTMLElement): void {
    const title = document.createElement("h2");
    title.textContent = "AstralSync";
    card.appendChild(title);

    const desc = document.createElement("p");
    desc.className = "astralsync-action-desc";
    desc.textContent = "Enter your master password to continue.";
    card.appendChild(desc);

    const input = document.createElement("input");
    input.type = "password";
    input.className = "astralsync-boot-input";
    input.placeholder = "Master password";
    input.autocomplete = "off";
    input.addEventListener("focus", () => {
      window.setTimeout(() => {
        try {
          input.scrollIntoView({ block: "center", behavior: "smooth" });
        } catch {
          // ignore
        }
      }, 220);
    });
    card.appendChild(input);

    const status = document.createElement("div");
    status.className = "astralsync-boot-status";
    card.appendChild(status);

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "mod-cta astralsync-boot-btn";
    nextBtn.textContent = "Next";
    card.appendChild(nextBtn);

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
    const title = document.createElement("h2");
    title.textContent = "Choose mode";
    card.appendChild(title);

    const list = document.createElement("div");
    list.className = "astralsync-startup-list";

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
      const row = document.createElement("div");
      row.className = "astralsync-startup-item";

      const textWrap = document.createElement("div");
      textWrap.className = "astralsync-startup-item-text";
      const label = document.createElement("strong");
      label.textContent = m.title;
      const desc = document.createElement("div");
      desc.className = "astralsync-startup-item-desc";
      desc.textContent = m.desc;
      textWrap.appendChild(label);
      textWrap.appendChild(desc);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = m.title;
      if (m.cta) btn.className = "mod-cta";
      btn.addEventListener("click", () => {
        this.finishWith(this.verifiedPassword, m.mode);
      });

      row.appendChild(textWrap);
      row.appendChild(btn);
      list.appendChild(row);
    }

    card.appendChild(list);
  }

  private finishWith(password: string, mode: StartupMode): void {
    this.destroy();
    this.onComplete({ password, mode });
  }
}
