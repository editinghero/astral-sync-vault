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
): Promise<Uint8Array> {
  const scopeId = await randomUuid();
  const dek = await generateDek();
  try {
    const payload: SerializedArchivePayload = {
      v: 1,
      createdAt: new Date().toISOString(),
      files: files.map((f) => ({
        logicalPath: f.logicalPath,
        lockState: f.lockState,
        dataB64: toBase64(f.data),
      })),
    };
    const keySlot = await wrapDekWithPassword({
      purpose: "export-archive",
      scopeId,
      password,
      dek,
      opsLimit,
      memLimit,
    });
    const ptBytes = utf8Encode(JSON.stringify(payload));
    try {
      return await encryptEnvelope({
        purpose: "export-archive",
        scopeId,
        scopeType: "export",
        dek,
        plaintext: ptBytes,
        keySlots: [keySlot],
      });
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
