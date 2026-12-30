import type { App } from "obsidian";
import type { LockScopeRecord } from "../types";
import type { LockManager } from "../lock/lock-manager";

const STYLE_ELEMENT_ID = "astralsync-explorer-mask";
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
 */
export class ExplorerMaskManager {
  private readonly app: App;
  private readonly lockManager: LockManager;
  private readonly getStatusText: () => string;
  private readonly getStatusClass: () => string;
  private readonly getActionLabel: () => string;
  private readonly onClickLockedScope: (scope: LockScopeRecord) => void;
  private readonly onOpenHome: () => void;
  private readonly onPrimaryAction: () => void;

  private styleEl: HTMLStyleElement | null = null;
  private observer: MutationObserver | null = null;
  private rafPending = false;
  private eventHandlers: Array<{ type: string; fn: (ev: Event) => void }> = [];

  constructor(opts: {
    app: App;
    lockManager: LockManager;
    getStatusText: () => string;
    getStatusClass: () => string;
    getActionLabel: () => string;
    onClickLockedScope: (scope: LockScopeRecord) => void;
    onOpenHome: () => void;
    onPrimaryAction: () => void;
  }) {
    this.app = opts.app;
    this.lockManager = opts.lockManager;
    this.getStatusText = opts.getStatusText;
    this.getStatusClass = opts.getStatusClass;
    this.getActionLabel = opts.getActionLabel;
    this.onClickLockedScope = opts.onClickLockedScope;
    this.onOpenHome = opts.onOpenHome;
    this.onPrimaryAction = opts.onPrimaryAction;
  }

  attach(): void {
    if (!this.styleEl) {
      this.styleEl = document.createElement("style");
      this.styleEl.id = STYLE_ELEMENT_ID;
      document.head.appendChild(this.styleEl);
    }
    if (this.eventHandlers.length === 0) {
      const handler = (ev: Event) => this.handleInteractCapture(ev);
      for (const type of ["pointerdown", "touchstart", "click"]) {
        document.addEventListener(type, handler, true);
        this.eventHandlers.push({ type, fn: handler });
      }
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
    if (this.styleEl) {
      this.styleEl.remove();
      this.styleEl = null;
    }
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
    this.updateStyles();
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

  private updateStyles(): void {
    if (!this.styleEl) return;
    // Keep real names visible (names are NOT encrypted on disk), just show subtle "(locked)" label
    // and keep locked folder contents collapsed until unlocked.
    this.styleEl.textContent = `
      .tree-item.nav-folder[${LOCKED_ATTR}="folder"] > .tree-item-children,
      .tree-item.nav-folder[${LOCKED_ATTR}="folder"] > .nav-folder-children {
        display: none !important;
      }
      [${LOCKED_ATTR}="folder"] > .tree-item-self .tree-item-inner::after,
      [${LOCKED_ATTR}="folder"] > .tree-item-self .nav-folder-title-content::after,
      .tree-item-self[${LOCKED_ATTR}="note"] .tree-item-inner::after,
      .tree-item-self[${LOCKED_ATTR}="note"] .nav-file-title-content::after,
      .tree-item-self[${LOCKED_ATTR}="vault"] .tree-item-inner::after {
        content: " (locked)";
        font-size: 0.85em;
        color: var(--text-muted);
      }
      [${LOCKED_ATTR}="folder"] .collapse-icon,
      [${LOCKED_ATTR}="folder"] .nav-folder-collapse-indicator {
        opacity: 0.35;
      }
    `;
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
      let strip = container.querySelector(`.${STRIP_CLASS}`) as HTMLElement | null;
      if (!strip) {
        strip = document.createElement("div");
        strip.className = STRIP_CLASS;
        const header = container.querySelector(".nav-header");
        if (header && header.parentElement) {
          header.parentElement.insertBefore(strip, header);
        } else {
          container.prepend(strip);
        }
      }
      strip.innerHTML = "";
      const statusSpan = document.createElement("span");
      statusSpan.className = `astralsync-badge ${this.getStatusClass()}`;
      statusSpan.textContent = this.getStatusText();
      strip.appendChild(statusSpan);

      const actions = document.createElement("span");
      actions.className = "astralsync-strip-actions";

      const syncBtn = document.createElement("button");
      syncBtn.type = "button";
      syncBtn.className = "astralsync-strip-btn";
      syncBtn.textContent = this.getActionLabel();
      syncBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.onPrimaryAction();
      });
      actions.appendChild(syncBtn);

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "astralsync-strip-btn";
      openBtn.textContent = "Home";
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.onOpenHome();
      });
      actions.appendChild(openBtn);

      strip.appendChild(actions);
    }
  }

  private handleInteractCapture(ev: Event): void {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const row = target.closest(
      '.workspace-leaf-content[data-type="file-explorer"] .tree-item-self[data-path], .workspace-leaf-content[data-type="file-explorer"] .nav-folder-title[data-path], .workspace-leaf-content[data-type="file-explorer"] .nav-file-title[data-path]',
    ) as HTMLElement | null;
    if (!row) return;
    const rawPath = row.getAttribute("data-path");
    if (!rawPath) return;

    const hit = this.matchLockedScope(rawPath);
    if (!hit) return;

    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();

    if (ev.type === "click") {
      this.onClickLockedScope(hit);
    }
  }
}
