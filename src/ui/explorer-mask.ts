import type { App } from "obsidian";
import type { LockScopeRecord } from "../types";
import type { LockManager } from "../lock/lock-manager";

const STRIP_CLASS = "astralsync-explorer-strip";
const LOCKED_ATTR = "data-astralsync-locked";

function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Adds subtle `(locked)` state markers to locked items in Obsidian's File Explorer
 * (real names remain visible on purpose because local filenames are not encrypted on disk,
 * so users know to use neutral names for sensitive notes/folders), blocks touch/click
 * interaction on locked items so they prompt to unlock instead of opening, and renders
 * the rounded status/Push/Home strip at the top of the File Explorer.
 *
 * Styling lives in styles.css (no runtime <style> element creation).
 */
export class ExplorerMaskManager {
  private readonly app: App;
  private readonly lockManager: LockManager;
  private readonly getStatusText: () => string;
  private readonly getStatusClass: () => string;
  private readonly getActionLabel: () => string;
  private readonly getIsVaultLocked?: () => boolean;
  private readonly onClickLockedScope: (scope: LockScopeRecord, clickedPath: string) => void;
  private readonly onOpenHome: () => void;
  private readonly onPrimaryAction: () => void;
  private readonly onUnlockVault?: () => void;

  private observer: MutationObserver | null = null;
  private rafPending = false;
  private eventHandlers: Array<{ type: string; fn: (ev: Event) => void }> = [];

  constructor(opts: {
    app: App;
    lockManager: LockManager;
    getStatusText: () => string;
    getStatusClass: () => string;
    getActionLabel: () => string;
    getIsVaultLocked?: () => boolean;
    onClickLockedScope: (scope: LockScopeRecord, clickedPath: string) => void;
    onOpenHome: () => void;
    onPrimaryAction: () => void;
    onUnlockVault?: () => void;
  }) {
    this.app = opts.app;
    this.lockManager = opts.lockManager;
    this.getStatusText = opts.getStatusText;
    this.getStatusClass = opts.getStatusClass;
    this.getActionLabel = opts.getActionLabel;
    this.getIsVaultLocked = opts.getIsVaultLocked;
    this.onClickLockedScope = opts.onClickLockedScope;
    this.onOpenHome = opts.onOpenHome;
    this.onPrimaryAction = opts.onPrimaryAction;
    this.onUnlockVault = opts.onUnlockVault;
  }

  attach(): void {
    if (this.eventHandlers.length === 0) {
      const handler = (ev: Event) => this.handleInteractCapture(ev);
      // Only intercept click in capture phase so Android swipe-scrolling and synthetic clicks are not cancelled.
      document.addEventListener("click", handler, true);
      this.eventHandlers.push({ type: "click", fn: handler });
    }
    if (!this.observer) {
      this.observer = new MutationObserver(() => {
        if (this.rafPending) return;
        this.rafPending = true;
        window.requestAnimationFrame(() => {
          this.rafPending = false;
          this.applyDomBadges();
        });
      });
      this.observer.observe(document.body, { childList: true, subtree: true });
    }
    this.update();
  }

  detach(): void {
    for (const h of this.eventHandlers) {
      document.removeEventListener(h.type, h.fn, true);
    }
    this.eventHandlers = [];
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    document.querySelectorAll(`[${LOCKED_ATTR}]`).forEach((el) => {
      el.removeAttribute(LOCKED_ATTR);
    });
    document.querySelectorAll(`.${STRIP_CLASS}`).forEach((el) => el.remove());
  }

  update(): void {
    this.applyDomBadges();
    this.updateExplorerStrip();
  }

  private getLockedScopes(): LockScopeRecord[] {
    return Object.values(this.lockManager.getScopes()).filter(
      (s) => !this.lockManager.isScopeUnlocked(s.scopeId),
    );
  }

  private matchLockedScope(rawPath: string): LockScopeRecord | null {
    const path = normPath(rawPath);
    if (!path) return null;
    const locked = this.getLockedScopes();
    return (
      locked.find((s) => {
        if (s.scopeType === "vault") return true;
        const target = normPath(s.targetPath);
        if (s.scopeType === "note") return path === target;
        return path === target || path.startsWith(`${target}/`);
      }) ?? null
    );
  }

  private applyDomBadges(): void {
    const explorerEls = document.querySelectorAll(
      '.workspace-leaf-content[data-type="file-explorer"] .tree-item-self[data-path]',
    );
    explorerEls.forEach((el) => {
      const rawPath = el.getAttribute("data-path");
      if (!rawPath) return;
      const path = normPath(rawPath);
      const treeItem = el.closest(".tree-item");

      const setAttrIfChanged = (node: Element | null, val: string | null) => {
        if (!node) return;
        if (val === null) {
          if (node.hasAttribute(LOCKED_ATTR)) node.removeAttribute(LOCKED_ATTR);
        } else if (node.getAttribute(LOCKED_ATTR) !== val) {
          node.setAttribute(LOCKED_ATTR, val);
        }
      };

      const hit = this.matchLockedScope(path);
      if (!hit) {
        setAttrIfChanged(el, null);
        setAttrIfChanged(treeItem, null);
        return;
      }

      if (hit.scopeType === "folder") {
        const target = normPath(hit.targetPath);
        if (path === target) {
          setAttrIfChanged(el, "folder");
          setAttrIfChanged(treeItem, "folder");
          if (treeItem && !treeItem.classList.contains("is-collapsed")) {
            treeItem.classList.add("is-collapsed");
          }
        } else {
          setAttrIfChanged(el, "note");
          setAttrIfChanged(treeItem, "note");
        }
      } else if (hit.scopeType === "note") {
        setAttrIfChanged(el, "note");
        setAttrIfChanged(treeItem, "note");
      } else {
        setAttrIfChanged(el, "vault");
        setAttrIfChanged(treeItem, "vault");
      }
    });
  }

  private updateExplorerStrip(): void {
    const leaves = this.app.workspace.getLeavesOfType("file-explorer");
    for (const leaf of leaves) {
      const container = leaf.view.containerEl;
      if (!container) continue;
      let strip = container.querySelector<HTMLElement>(`.${STRIP_CLASS}`);
      if (!strip) {
        strip = container.createDiv({ cls: STRIP_CLASS });
        const header = container.querySelector(".nav-header");
        if (header?.parentElement) {
          header.parentElement.insertBefore(strip, header);
        } else {
          container.prepend(strip);
        }
      }
      strip.empty();
      strip.createSpan({
        cls: `astralsync-badge ${this.getStatusClass()}`,
        text: this.getStatusText(),
      });

      const actions = strip.createSpan({ cls: "astralsync-strip-actions" });

      if (this.getIsVaultLocked?.() && this.onUnlockVault) {
        const unlockBtn = actions.createEl("button", {
          cls: "astralsync-strip-btn mod-cta",
          text: "Unlock",
          attr: { type: "button" },
        });
        unlockBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.onUnlockVault?.();
        });
      } else {
        const syncBtn = actions.createEl("button", {
          cls: "astralsync-strip-btn",
          text: this.getActionLabel(),
          attr: { type: "button" },
        });
        syncBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.onPrimaryAction();
        });
      }

      const openBtn = actions.createEl("button", {
        cls: "astralsync-strip-btn",
        text: "Home",
        attr: { type: "button" },
      });
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.onOpenHome();
      });
    }
  }

  private handleInteractCapture(ev: Event): void {
    if (!(ev.target instanceof Element)) return;
    const row = ev.target.closest(
      '.workspace-leaf-content[data-type="file-explorer"] .tree-item-self[data-path], .workspace-leaf-content[data-type="file-explorer"] .nav-folder-title[data-path], .workspace-leaf-content[data-type="file-explorer"] .nav-file-title[data-path]',
    );
    if (!row) return;
    const rawPath = row.getAttribute("data-path");
    if (!rawPath) return;

    const hit = this.matchLockedScope(rawPath);
    if (!hit) return;

    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();

    if (ev.type === "click") {
      this.onClickLockedScope(hit, normPath(rawPath));
    }
  }
}
