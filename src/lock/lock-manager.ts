import {
  DEFAULT_KDF_MEM_LIMIT,
  DEFAULT_KDF_OPS_LIMIT,
  type KeySlot,
  type LockScopeRecord,
  type LockState,
} from "../types";
import {
  armorEnvelope,
  getParentFolder,
  isArmoredEnvelope,
  isMarkdownPath,
  normalizeVaultPath,
  unarmorEnvelope,
  utf8Decode,
  utf8Encode,
} from "../crypto/encoding";
import {
  decryptEnvelopeWithDek,
  encryptEnvelope,
  generateDek,
  hasEnvelopeMagic,
  parseEnvelopeHeader,
  randomUuid,
  unwrapDekWithPassword,
  wrapDekWithPassword,
  zeroBytes,
} from "../crypto/envelope";

export const WRONG_PASSWORD_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000, 10000];

export function detectLockStateFromBytes(
  logicalPath: string,
  bytes: Uint8Array,
): { lockState: LockState; scopeId?: string; envelopeBytes?: Uint8Array } {
  try {
    if (isMarkdownPath(logicalPath)) {
      const text = utf8Decode(bytes);
      if (!isArmoredEnvelope(text)) return { lockState: "unlocked" };
      const env = unarmorEnvelope(text);
      if (!hasEnvelopeMagic(env)) return { lockState: "unlocked" };
      const parsed = parseEnvelopeHeader(env);
      if (parsed.header.purpose !== "lock-payload") {
        return { lockState: "unlocked" };
      }
      return {
        lockState: "locked",
        scopeId: parsed.header.scopeId,
        envelopeBytes: env,
      };
    }
    if (!hasEnvelopeMagic(bytes)) return { lockState: "unlocked" };
    const parsed = parseEnvelopeHeader(bytes);
    if (parsed.header.purpose !== "lock-payload") {
      return { lockState: "unlocked" };
    }
    return {
      lockState: "locked",
      scopeId: parsed.header.scopeId,
      envelopeBytes: bytes,
    };
  } catch {
    return { lockState: "unlocked" };
  }
}

export function isPathWithinScope(
  logicalPath: string,
  scope: Pick<LockScopeRecord, "scopeType" | "targetPath">,
): boolean {
  const normPath = normalizeVaultPath(logicalPath);
  const normTarget =
    scope.targetPath === "" ? "" : normalizeVaultPath(scope.targetPath);
  if (scope.scopeType === "vault") return true;
  if (scope.scopeType === "note") return normPath === normTarget;
  // folder scope
  if (normTarget === "") return true;
  return normPath === normTarget || normPath.startsWith(`${normTarget}/`);
}

export function findEffectiveScope(
  logicalPath: string,
  locks: Record<string, LockScopeRecord>,
): LockScopeRecord | null {
  const normPath = normalizeVaultPath(logicalPath);
  let bestNote: LockScopeRecord | null = null;
  let bestFolder: LockScopeRecord | null = null;
  let bestFolderDepth = -1;
  let vaultScope: LockScopeRecord | null = null;

  for (const scope of Object.values(locks)) {
    if (scope.scopeType === "note") {
      if (normalizeVaultPath(scope.targetPath) === normPath) {
        bestNote = scope;
      }
    } else if (scope.scopeType === "folder") {
      if (isPathWithinScope(normPath, scope)) {
        const depth = normalizeVaultPath(scope.targetPath).split("/").filter(Boolean).length;
        if (depth > bestFolderDepth) {
          bestFolderDepth = depth;
          bestFolder = scope;
        }
      }
    } else if (scope.scopeType === "vault") {
      vaultScope = scope;
    }
  }
  return bestNote ?? bestFolder ?? vaultScope;
}

export class LockManager {
  private scopes: Record<string, LockScopeRecord>;
  private deletedScopeIds: Set<string>;
  private unlockedDeks = new Map<string, Uint8Array>();
  private failedAttempts = new Map<string, number>();
  private lastActivityAt: number;
  private crashRecoveredFromUnlocked: boolean;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(
    initialScopes: Record<string, LockScopeRecord> = {},
    opts?: {
      deletedScopeIds?: string[];
      previousSessionActiveUnlocked?: boolean;
      nowFn?: () => number;
      sleepFn?: (ms: number) => Promise<void>;
    },
  ) {
    this.scopes = { ...initialScopes };
    this.deletedScopeIds = new Set(opts?.deletedScopeIds ?? []);
    this.nowFn = opts?.nowFn ?? (() => Date.now());
    this.sleepFn =
      opts?.sleepFn ??
      ((ms) =>
        new Promise((resolve) => {
          if (typeof window !== "undefined") {
            window.setTimeout(resolve, ms);
          } else {
            resolve();
          }
        }));
    this.lastActivityAt = this.nowFn();
    // Always start completely locked; flag crash recovery if previous session exited while unlocked.
    this.crashRecoveredFromUnlocked = Boolean(opts?.previousSessionActiveUnlocked);
  }

  getScopes(): Record<string, LockScopeRecord> {
    return { ...this.scopes };
  }

  replaceScopes(nextScopes: Record<string, LockScopeRecord>): void {
    this.scopes = { ...nextScopes };
    // Drop unlocked keys for removed scopes
    for (const [scopeId, dek] of this.unlockedDeks.entries()) {
      if (!this.scopes[scopeId]) {
        zeroBytes(dek);
        this.unlockedDeks.delete(scopeId);
      }
    }
  }

  getDeletedScopeIds(): string[] {
    return Array.from(this.deletedScopeIds);
  }

  mergeRemoteKeyring(remoteKeyring: Record<string, LockScopeRecord>): void {
    // Prune deletedScopeIds that are no longer present in the remote keyring.
    for (const delId of Array.from(this.deletedScopeIds)) {
      if (!remoteKeyring[delId]) {
        this.deletedScopeIds.delete(delId);
      }
    }
    for (const [scopeId, rec] of Object.entries(remoteKeyring)) {
      if (this.deletedScopeIds.has(scopeId)) continue;
      if (!this.scopes[scopeId]) {
        this.scopes[scopeId] = rec;
      }
    }
  }

  didRecoverFromCrash(): boolean {
    return this.crashRecoveredFromUnlocked;
  }

  clearCrashRecoveryFlag(): void {
    this.crashRecoveredFromUnlocked = false;
  }

  hasUnlockedScopes(): boolean {
    return this.unlockedDeks.size > 0;
  }

  getUnlockedScopeIds(): string[] {
    return Array.from(this.unlockedDeks.keys());
  }

  isScopeUnlocked(scopeId: string): boolean {
    return this.unlockedDeks.has(scopeId);
  }

  getScope(scopeId: string): LockScopeRecord | undefined {
    return this.scopes[scopeId];
  }

  getEffectiveScopeForPath(logicalPath: string): LockScopeRecord | null {
    return findEffectiveScope(logicalPath, this.scopes);
  }

  /**
   * Returns the locking scope if `logicalPath` is blocked by an unlocked=false
   * vault, folder, or note lock scope; otherwise null.
   */
  findLockedBlockingScope(logicalPath: string): LockScopeRecord | null {
    const scope = this.getEffectiveScopeForPath(logicalPath);
    if (!scope) return null;
    return this.unlockedDeks.has(scope.scopeId) ? null : scope;
  }

  touchActivity(): void {
    this.lastActivityAt = this.nowFn();
  }

  checkIdleLock(idleLockMinutes: number): boolean {
    if (idleLockMinutes <= 0 || this.unlockedDeks.size === 0) return false;
    const elapsedMs = this.nowFn() - this.lastActivityAt;
    if (elapsedMs >= idleLockMinutes * 60_000) {
      this.lockAll();
      return true;
    }
    return false;
  }

  getWrongPasswordDelayMs(scopeId: string): number {
    const count = this.failedAttempts.get(scopeId) ?? 0;
    const idx = Math.min(count, WRONG_PASSWORD_DELAYS_MS.length - 1);
    return WRONG_PASSWORD_DELAYS_MS[idx];
  }

  getFailedAttemptCount(scopeId: string): number {
    return this.failedAttempts.get(scopeId) ?? 0;
  }

  async createLockScope(opts: {
    scopeType: "vault" | "folder" | "note";
    targetPath: string;
    password: string;
    opsLimit?: number;
    memLimit?: number;
  }): Promise<LockScopeRecord> {
    const targetPath =
      opts.scopeType === "vault" ? "" : normalizeVaultPath(opts.targetPath);
    const scopeId = await randomUuid();
    const dek = await generateDek();
    const slot = await wrapDekWithPassword({
      purpose: "lock-payload",
      scopeId,
      password: opts.password,
      dek,
      opsLimit: opts.opsLimit ?? DEFAULT_KDF_OPS_LIMIT,
      memLimit: opts.memLimit ?? DEFAULT_KDF_MEM_LIMIT,
    });
    const record: LockScopeRecord = {
      scopeId,
      scopeType: opts.scopeType,
      targetPath,
      keySlots: [slot],
    };
    this.scopes[scopeId] = record;
    this.unlockedDeks.set(scopeId, dek);
    this.touchActivity();
    return record;
  }

  removeScope(scopeId: string): void {
    this.lockScope(scopeId);
    delete this.scopes[scopeId];
    this.deletedScopeIds.add(scopeId);
  }

  async unlockScope(
    scopeId: string,
    password: string,
    fallbackKeySlots?: KeySlot[],
  ): Promise<void> {
    const delayMs = this.getWrongPasswordDelayMs(scopeId);
    if (delayMs > 0) {
      await this.sleepFn(delayMs);
    }
    const keySlots = this.scopes[scopeId]?.keySlots ?? fallbackKeySlots;
    if (!keySlots || keySlots.length === 0) {
      throw new Error(`No lock key slots found for scope ${scopeId}`);
    }
    try {
      const dek = await unwrapDekWithPassword(
        "lock-payload",
        scopeId,
        keySlots,
        password,
      );
      this.failedAttempts.delete(scopeId);
      const existing = this.unlockedDeks.get(scopeId);
      if (existing) zeroBytes(existing);
      this.unlockedDeks.set(scopeId, dek);
      this.touchActivity();
    } catch (err) {
      const next = (this.failedAttempts.get(scopeId) ?? 0) + 1;
      this.failedAttempts.set(scopeId, next);
      throw err;
    }
  }

  async unlockEnvelopeWithPassword(
    logicalPath: string,
    rawDiskBytes: Uint8Array,
    password: string,
  ): Promise<{ scopeId: string; plaintext: Uint8Array }> {
    const det = detectLockStateFromBytes(logicalPath, rawDiskBytes);
    if (det.lockState !== "locked" || !det.envelopeBytes) {
      return { scopeId: "", plaintext: rawDiskBytes };
    }
    const parsed = parseEnvelopeHeader(det.envelopeBytes);
    const scopeId = parsed.header.scopeId;
    await this.unlockScope(scopeId, password, parsed.header.keySlots);
    const dek = this.unlockedDeks.get(scopeId);
    if (!dek) throw new Error("Failed to retain unlocked key");
    const { plaintext } = await decryptEnvelopeWithDek(
      det.envelopeBytes,
      dek,
      "lock-payload",
    );
    return { scopeId, plaintext };
  }

  canDecryptFileInMemory(logicalPath: string, rawDiskBytes: Uint8Array): boolean {
    const det = detectLockStateFromBytes(logicalPath, rawDiskBytes);
    if (det.lockState !== "locked" || !det.scopeId) return true;
    // Strict rule: unlocking a folder/vault ONLY opens files bearing that scopeId;
    // items with their own custom lock scopeId stay locked!
    return this.unlockedDeks.has(det.scopeId);
  }

  async decryptFileBytesInMemory(
    logicalPath: string,
    rawDiskBytes: Uint8Array,
  ): Promise<{ lockState: LockState; scopeId?: string; plaintext: Uint8Array }> {
    const det = detectLockStateFromBytes(logicalPath, rawDiskBytes);
    if (det.lockState !== "locked" || !det.envelopeBytes || !det.scopeId) {
      return { lockState: "unlocked", plaintext: rawDiskBytes };
    }
    const dek = this.unlockedDeks.get(det.scopeId);
    if (!dek) {
      throw new Error(
        `Item "${logicalPath}" is locked by scope ${det.scopeId}. Unlock that scope first.`,
      );
    }
    this.touchActivity();
    const { plaintext } = await decryptEnvelopeWithDek(
      det.envelopeBytes,
      dek,
      "lock-payload",
    );
    return {
      lockState: "locked",
      scopeId: det.scopeId,
      plaintext,
    };
  }

  async encryptFileBytesForScope(
    logicalPath: string,
    plaintext: Uint8Array,
    scopeId: string,
  ): Promise<Uint8Array> {
    const scope = this.scopes[scopeId];
    if (!scope) throw new Error(`Unknown lock scope: ${scopeId}`);
    const dek = this.unlockedDeks.get(scopeId);
    if (!dek) {
      throw new Error(
        `Lock scope ${scopeId} is currently locked. Unlock before saving encrypted changes.`,
      );
    }
    this.touchActivity();
    const envelope = await encryptEnvelope({
      purpose: "lock-payload",
      scopeId: scope.scopeId,
      scopeType: scope.scopeType,
      dek,
      plaintext,
      keySlots: scope.keySlots,
    });
    if (isMarkdownPath(logicalPath)) {
      return utf8Encode(armorEnvelope(envelope));
    }
    return envelope;
  }

  lockScope(scopeId: string): void {
    const dek = this.unlockedDeks.get(scopeId);
    if (dek) {
      zeroBytes(dek);
      this.unlockedDeks.delete(scopeId);
    }
  }

  lockAll(): void {
    for (const dek of this.unlockedDeks.values()) {
      zeroBytes(dek);
    }
    this.unlockedDeks.clear();
  }

  /**
   * Lists paths affected when locking a folder/vault, excluding paths that
   * already have a more specific custom lock scope.
   */
  shouldFileInheritScope(logicalPath: string, scopeId: string): boolean {
    const scope = this.scopes[scopeId];
    if (!scope) return false;
    if (!isPathWithinScope(logicalPath, scope)) return false;
    const effective = this.getEffectiveScopeForPath(logicalPath);
    return effective?.scopeId === scopeId;
  }

  /**
   * Helper for displaying which parent folder owns a scope.
   */
  getScopeDisplayLabel(scope: LockScopeRecord): string {
    if (scope.scopeType === "vault") return "Entire vault";
    if (scope.scopeType === "folder") return `Folder: ${scope.targetPath}`;
    const parent = getParentFolder(scope.targetPath);
    return parent
      ? `Note: ${scope.targetPath}`
      : `Note: ${scope.targetPath}`;
  }
}
