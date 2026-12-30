import {
  DEFAULT_KDF_MEM_LIMIT,
  DEFAULT_KDF_OPS_LIMIT,
  type LockState,
} from "../types";
import { fromBase64, toBase64, utf8Decode, utf8Encode } from "./encoding";
import {
  decryptEnvelopeWithPassword,
  encryptEnvelope,
  generateDek,
  randomUuid,
  wrapDekWithPassword,
  zeroBytes,
} from "./envelope";

export interface ExportArchiveFile {
  logicalPath: string;
  lockState: LockState;
  data: Uint8Array;
}

interface SerializedArchivePayload {
  v: 1;
  createdAt: string;
  files: Array<{
    logicalPath: string;
    lockState: LockState;
    dataB64: string;
  }>;
}

export async function createEncryptedExportArchive(
  files: ExportArchiveFile[],
  password: string,
  opsLimit = DEFAULT_KDF_OPS_LIMIT,
  memLimit = DEFAULT_KDF_MEM_LIMIT,
  onProgress?: (pct: number, step: string) => void,
): Promise<Uint8Array> {
  const scopeId = await randomUuid();
  const dek = await generateDek();
  try {
    const serializedFiles: SerializedArchivePayload["files"] = [];
    const total = Math.max(1, files.length);
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      serializedFiles.push({
        logicalPath: f.logicalPath,
        lockState: f.lockState,
        dataB64: toBase64(f.data),
      });
      if (onProgress && (i === 0 || (i + 1) % 10 === 0 || i + 1 === files.length)) {
        onProgress(Math.round(((i + 1) / total) * 45), `Packing ${i + 1}/${files.length}...`);
        if (typeof window !== "undefined") {
          await new Promise((r) => window.setTimeout(r, 0));
        }
      }
    }
    const payload: SerializedArchivePayload = {
      v: 1,
      createdAt: new Date().toISOString(),
      files: serializedFiles,
    };
    onProgress?.(55, "Deriving export key (Argon2id)...");
    if (typeof window !== "undefined") {
      await new Promise((r) => window.setTimeout(r, 0));
    }
    const keySlot = await wrapDekWithPassword({
      purpose: "export-archive",
      scopeId,
      password,
      dek,
      opsLimit,
      memLimit,
    });
    onProgress?.(75, "Encrypting archive (XChaCha20-Poly1305)...");
    if (typeof window !== "undefined") {
      await new Promise((r) => window.setTimeout(r, 0));
    }
    const ptBytes = utf8Encode(JSON.stringify(payload));
    try {
      const env = await encryptEnvelope({
        purpose: "export-archive",
        scopeId,
        scopeType: "export",
        dek,
        plaintext: ptBytes,
        keySlots: [keySlot],
      });
      onProgress?.(100, "Encrypted");
      return env;
    } finally {
      zeroBytes(ptBytes);
    }
  } finally {
    zeroBytes(dek);
  }
}

export async function extractEncryptedExportArchive(
  envelopeBytes: Uint8Array,
  password: string,
): Promise<{ createdAt: string; files: ExportArchiveFile[] }> {
  const { plaintext } = await decryptEnvelopeWithPassword(
    envelopeBytes,
    password,
    "export-archive",
  );
  try {
    const parsed = JSON.parse(utf8Decode(plaintext)) as SerializedArchivePayload;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.files)) {
      throw new Error("Invalid export archive payload");
    }
    return {
      createdAt: parsed.createdAt,
      files: parsed.files.map((f) => ({
        logicalPath: f.logicalPath,
        lockState: f.lockState,
        data: fromBase64(f.dataB64),
      })),
    };
  } finally {
    zeroBytes(plaintext);
  }
}
