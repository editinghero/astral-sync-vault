import type { App, TFile } from "obsidian";
import { utf8Decode, utf8Encode } from "../crypto/encoding";
import { zeroBytes } from "../crypto/envelope";
import { detectLockStateFromBytes, type LockManager } from "../lock/lock-manager";

export const LOCKED_PLACEHOLDER_TEXT =
  "This note is locked by AstralSync.\n\nEnter your password to view and edit it here.\nDo not edit this message.";

/**
 * In-place Obsidian editor bridge (enabled by default).
 *
 * Keeps normal Obsidian editing, live preview, formulas, and autosave working
 * directly inside Obsidian while storing ciphertext on disk:
 * - Intercepts Vault.read, Vault.cachedRead, Vault.modify, and Vault.process.
 * - AstralSync's own storage layer uses vault.adapter.readBinary/writeBinary,
 *   so hashing, encryption, backups, and sync always touch raw disk bytes.
 * - While unlocked in memory, Vault.read/cachedRead return decrypted plaintext
 *   and Vault.modify/process re-encrypt before writing to disk.
 * - While locked, Vault.read returns a short placeholder and Vault.modify/process
 *   throw so Obsidian autosave can NEVER overwrite ciphertext on disk.
 *
 * Security caveats (documented openly in Settings & docs):
 * - Other installed plugins calling Vault.read/cachedRead while a note is unlocked
 *   in memory can see its decrypted plaintext.
 * - Obsidian's internal MetadataCache worker reads raw bytes directly from disk,
 *   so outgoing links/tags inside locked files are not indexed while encrypted.
 */
export class ObsidianEditorBridge {
  private readonly app: App;
  private readonly lockManager: LockManager;
  private readonly isReadOnly: () => boolean;
  private active = false;
  private origRead: ((file: TFile) => Promise<string>) | null = null;
  private origCachedRead: ((file: TFile) => Promise<string>) | null = null;
  private origModify: ((file: TFile, data: string, options?: unknown) => Promise<void>) | null = null;
  private origProcess:
    | ((file: TFile, fn: (data: string) => string, options?: unknown) => Promise<string>)
    | null = null;

  constructor(
    app: App,
    lockManager: LockManager,
    isReadOnly: () => boolean = () => false,
  ) {
    this.app = app;
    this.lockManager = lockManager;
    this.isReadOnly = isReadOnly;
  }

  isActive(): boolean {
    return this.active;
  }

  enable(): void {
    if (this.active) return;
    const vault = this.app.vault as unknown as {
      read: (file: TFile) => Promise<string>;
      cachedRead: (file: TFile) => Promise<string>;
      modify: (file: TFile, data: string, options?: unknown) => Promise<void>;
      process?: (file: TFile, fn: (data: string) => string, options?: unknown) => Promise<string>;
    };
    this.origRead = vault.read.bind(vault);
    this.origCachedRead = vault.cachedRead.bind(vault);
    this.origModify = vault.modify.bind(vault);
    this.origProcess = vault.process ? vault.process.bind(vault) : null;

    const readDecryptedOrPlaceholder = async (
      file: TFile,
      fallback: (f: TFile) => Promise<string>,
    ): Promise<string> => {
      const raw = await fallback(file);
      const rawBytes = utf8Encode(raw);
      const det = detectLockStateFromBytes(file.path, rawBytes);
      if (det.lockState !== "locked" || !det.scopeId) return raw;
      if (!this.lockManager.isScopeUnlocked(det.scopeId)) {
        return LOCKED_PLACEHOLDER_TEXT;
      }
      const dec = await this.lockManager.decryptFileBytesInMemory(file.path, rawBytes);
      try {
        return utf8Decode(dec.plaintext);
      } finally {
        zeroBytes(dec.plaintext);
      }
    };

    vault.read = (file: TFile) => readDecryptedOrPlaceholder(file, this.origRead!);
    vault.cachedRead = (file: TFile) => readDecryptedOrPlaceholder(file, this.origCachedRead!);

    vault.modify = async (file: TFile, data: string, options?: unknown) => {
      if (this.isReadOnly()) {
        throw new Error("Read-only mode: switch to Edit mode to change notes.");
      }
      const currentRaw = await this.origRead!(file);
      const det = detectLockStateFromBytes(file.path, utf8Encode(currentRaw));
      if (det.lockState === "locked" && det.scopeId) {
        if (!this.lockManager.isScopeUnlocked(det.scopeId)) {
          throw new Error(`Locked note "${file.path}": unlock before saving.`);
        }
        const ptBytes = utf8Encode(data);
        try {
          const encrypted = await this.lockManager.encryptFileBytesForScope(
            file.path,
            ptBytes,
            det.scopeId,
          );
          await this.origModify!(file, utf8Decode(encrypted), options);
          return;
        } finally {
          zeroBytes(ptBytes);
        }
      }
      await this.origModify!(file, data, options);
    };

    if (this.origProcess) {
      vault.process = async (
        file: TFile,
        fn: (data: string) => string,
        options?: unknown,
      ): Promise<string> => {
        if (this.isReadOnly()) {
          throw new Error("Read-only mode: switch to Edit mode to change notes.");
        }
        const currentRaw = await this.origRead!(file);
        const det = detectLockStateFromBytes(file.path, utf8Encode(currentRaw));
        if (det.lockState !== "locked" || !det.scopeId) {
          return this.origProcess!(file, fn, options);
        }
        if (!this.lockManager.isScopeUnlocked(det.scopeId)) {
          throw new Error(`Locked note "${file.path}": unlock before editing.`);
        }
        const dec = await this.lockManager.decryptFileBytesInMemory(
          file.path,
          utf8Encode(currentRaw),
        );
        let nextPlain = "";
        try {
          nextPlain = fn(utf8Decode(dec.plaintext));
        } finally {
          zeroBytes(dec.plaintext);
        }
        const ptBytes = utf8Encode(nextPlain);
        try {
          const encrypted = await this.lockManager.encryptFileBytesForScope(
            file.path,
            ptBytes,
            det.scopeId,
          );
          await this.origModify!(file, utf8Decode(encrypted), options);
          return nextPlain;
        } finally {
          zeroBytes(ptBytes);
        }
      };
    }

    this.active = true;
  }

  disable(): void {
    if (!this.active) return;
    const vault = this.app.vault as unknown as {
      read: (file: TFile) => Promise<string>;
      cachedRead: (file: TFile) => Promise<string>;
      modify: (file: TFile, data: string, options?: unknown) => Promise<void>;
      process?: (file: TFile, fn: (data: string) => string, options?: unknown) => Promise<string>;
    };
    if (this.origRead) vault.read = this.origRead;
    if (this.origCachedRead) vault.cachedRead = this.origCachedRead;
    if (this.origModify) vault.modify = this.origModify;
    if (this.origProcess) vault.process = this.origProcess;
    this.origRead = null;
    this.origCachedRead = null;
    this.origModify = null;
    this.origProcess = null;
    this.active = false;
  }
}
