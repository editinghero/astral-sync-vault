# AstralSync Envelope Format Specification v1 (`ASENC\x00\x01\x00`)

This document defines the exact byte-level wire format used by AstralSync for:
- Locally locked notes (ASCII-armored inside `.md` files)
- Locally locked attachments (raw binary)
- Remote encrypted sync blobs (`obj/<id>.asb`, raw binary)
- Remote encrypted sync manifests (`meta/latest.asm`, raw binary)
- Offline encrypted export archives (`.asexport`, raw binary)

All primitives come solely from **libsodium** (`libsodium-wrappers-sumo`). Zero custom primitives.

## 1. Cryptographic Primitives
- **KDF**: Argon2id v1.3 (`crypto_pwhash_ALG_ARGON2ID13`)
  - Default `opsLimit`: `3`
  - Default `memLimit`: `67108864` bytes (64 MiB)
  - `salt`: 16 random bytes (`crypto_pwhash_SALTBYTES`), unique per key slot
  - Output: 32-byte `KEK` (Key Encryption Key)
- **AEAD**: XChaCha20-Poly1305-IETF (`crypto_aead_xchacha20poly1305_ietf`)
  - `DEK`: 32 random bytes, unique per scope/vault/export
  - `nonce`: 24 random bytes per encryption operation (never reused)
  - `tag`: 16 bytes appended by libsodium
- **Content Hash** (stored only inside encrypted sync manifests, never in clear headers):
  - BLAKE2b-256 (`crypto_generichash(32, bytes)`), lowercase hex (64 chars)

## 2. Binary Envelope Layout

All multi-byte integers are unsigned **big-endian**.

| Offset | Length | Field | Description |
|---|---|---|---|
| `0` | `8` | `MAGIC` | Fixed bytes: `41 53 45 4E 43 00 01 00` (`"ASENC\0\x01\0"`) |
| `8` | `4` | `HEADER_LEN` | `uint32` byte length of `HEADER_JSON` (max `1048576` bytes) |
| `12` | `HEADER_LEN` | `HEADER_JSON` | UTF-8 JSON object (schema below) |
| `12 + HEADER_LEN` | variable | `CHUNKS` | Exactly `header.chunkCount` consecutive chunks (no trailing bytes permitted) |

### 2.1 `HEADER_JSON` Schema

```json
{
  "v": 1,
  "purpose": "lock-payload",
  "alg": "xchacha20poly1305-ietf",
  "scopeId": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  "scopeType": "note",
  "chunkSize": 1048576,
  "chunkCount": 1,
  "keySlots": [
    {
      "slotId": "9f2a1c4d-0000-4000-8000-000000000001",
      "type": "password",
      "kdf": {
        "alg": "argon2id13",
        "opsLimit": 3,
        "memLimit": 67108864,
        "saltB64": "<standard base64 of 16 bytes>"
      },
      "wrapNonceB64": "<standard base64 of 24 bytes>",
      "wrappedDekB64": "<standard base64 of 48 bytes (32-byte DEK + 16-byte tag)>"
    }
  ]
}
```

Field rules:
- `v`: Must equal `1`.
- `purpose`: One of `"lock-payload"`, `"sync-blob"`, `"sync-manifest"`, `"export-archive"`.
- `alg`: Must equal `"xchacha20poly1305-ietf"`.
- `scopeId`: Opaque random ID (UUID or hex). No plaintext names or paths.
- `scopeType`: One of `"vault"`, `"folder"`, `"note"`, `"sync"`, `"export"`.
- `chunkSize`: Positive integer (default `1048576` = 1 MiB).
- `chunkCount`: Positive integer `>= 1`. Empty payloads (`0` bytes) use `chunkCount = 1` with a single `0`-byte plaintext chunk (`ctLen = 16`).
- `keySlots`: Array of key slots (optional for `"sync-blob"` / `"sync-manifest"` when decrypted using the `syncDEK` from the remote vault header; **always present** on `"lock-payload"`, `"export-archive"`, and the sync vault header). v1 uses 1 password slot; the array leaves clean room for future password changes / multi-slot rotation in v2 without re-encrypting payload chunks.
- **Privacy rule**: Plaintext filenames, directory paths, timestamps, and plaintext hashes MUST NOT appear in `HEADER_JSON`.

### 2.2 Key Wrapping (`keySlots[i]`)

To wrap a 32-byte `DEK` under a password slot:
1. Derive `KEK = Argon2id13(utf8(password), base64Decode(slot.kdf.saltB64), slot.kdf.opsLimit, slot.kdf.memLimit, 32)`.
2. Build `wrapAAD` as UTF-8 bytes of:
   ```
   "ASENC-WRAP-V1\0" + header.purpose + "\0" + header.scopeId + "\0" + slot.slotId + "\0" + slot.kdf.alg + "\0" + String(slot.kdf.opsLimit) + "\0" + String(slot.kdf.memLimit) + "\0" + slot.kdf.saltB64
   ```
3. `wrappedDek = XChaCha20-Poly1305-IETF-Encrypt(key=KEK, nonce=wrapNonce, plaintext=DEK, aad=wrapAAD)`.
4. Verify `base64Decode(wrappedDekB64)` has length `48` (`32 + 16`) and `wrapNonce` has length `24`.

To unwrap:
1. Match `slot.type === "password"` and `slot.kdf.alg === "argon2id13"`.
2. Recompute `KEK` and `wrapAAD`, then decrypt `wrappedDek`.
3. Any wrong password, tampered parameter, or mismatched `purpose`/`scopeId`/`slotId` causes AEAD verification failure.
4. Zero `KEK` immediately with `sodium.memzero(kek)`.

### 2.3 Chunk Layout

For each `chunkIndex` from `0` to `header.chunkCount - 1`:

| Field | Length | Description |
|---|---|---|
| `nonce` | `24` | Random 24-byte nonce, unique per chunk |
| `ctLen` | `4` | `uint32` big-endian length of `ciphertext` (must be `>= 16`) |
| `ciphertext` | `ctLen` | XChaCha20-Poly1305 output (`plaintextLen + 16` tag bytes) |

`chunkAAD` for chunk `chunkIndex`:
```
prefix || uint32_be(chunkIndex) || uint8(chunkIndex === header.chunkCount - 1 ? 1 : 0)
```
where `prefix = rawBytes[0 .. 12 + HEADER_LEN)` (`MAGIC || HEADER_LEN || HEADER_JSON`).

Decoder invariants:
- Reject if `MAGIC` does not match.
- Reject if `HEADER_LEN === 0` or `HEADER_LEN > 1048576` or truncated.
- Reject if `header.v !== 1`, unknown `alg`, unknown `purpose`, `chunkCount < 1`, or `chunkSize < 1`.
- Reject if `ctLen < 16` or chunk extends past EOF.
- Reject if `DEK` length is not `32`.
- Reject if any trailing bytes remain after reading `chunkCount` chunks.
- Never return partial plaintext if a later chunk fails authentication!

## 3. ASCII Armor for Locked Markdown (`.md`) Notes

```text
<!-- astralsync:locked:v1 -->
-----BEGIN ASTRALSYNC ENCRYPTED-----
<standard base64 of the canonical binary envelope, line-wrapped at 76 chars>
-----END ASTRALSYNC ENCRYPTED-----
<!-- Warning: Encrypted with AstralSync. A forgotten password cannot be recovered. -->
```

Parsers extract the substring strictly between `-----BEGIN ASTRALSYNC ENCRYPTED-----` and `-----END ASTRALSYNC ENCRYPTED-----`, strip ASCII whitespace, and base64-decode to the canonical binary envelope. Detection checks for both markers and valid `MAGIC` prefix.

## 4. Sync Remote Repository Layout

All remote filenames are opaque; logical paths exist ONLY inside the encrypted manifest.

```text
astralsync.vault.json   # Sync header JSON containing scopeId, scopeType:"sync", and keySlots[] wrapping syncDEK (no raw keys/passwords, no filenames)
meta/latest.asm         # Encrypted sync-manifest envelope (encrypted with syncDEK)
meta/revs/<revId>.asm   # Optional recent revision snapshot for history/audit (encrypted with syncDEK)
obj/<32-hex>.asb        # Encrypted sync-blob envelopes (encrypted with syncDEK; random 16-byte hex IDs)
```

Each encrypted `obj/<32-hex>.asb` blob contains one of three plaintext payloads:

1. **Multi-file binary pack (`ASPK\x00\x01\x00\x00`)**: used on encrypted uploads to group files `<= 7 MiB` into blocks targeting `7 MiB` (`8 MiB` hard cap) without base64 or JSON inflation. Layout (big-endian unsigned integers):
   - `[0..8)`: magic bytes `41 53 50 4B 00 01 00 00` (`"ASPK\0\x01\0\0"`)
   - `[8..12)`: `entryCount` (`uint32`)
   - Repeated `entryCount` times: `pathLen` (`uint32`), `pathUtf8`, `dataLen` (`uint32`), raw `data` bytes.
   - Inside the encrypted `SyncManifest`, each packed `SyncFileEntry` records `remoteObjectId`, `packOffset`, `packLength`, `plainSize`, and `contentHash` (BLAKE2b-256 hex). Trailing bytes, duplicate paths, traversal segments, offset mismatches, and hash mismatches are rejected.
2. **File segment (`segments[]`)**: files larger than `7 MiB` (up to the user-configured max size, default `15 MiB`) are split into `<= 7 MiB` encrypted `obj/<32-hex>.asb` segments. `SyncFileEntry.segments[]` lists `{ remoteObjectId, offset, length }` in order, and the reconstructed file is verified against `plainSize` and `contentHash`.
3. **Single-file payload**: legacy single-file blobs and unencrypted-mode raw uploads.

Incremental pushes leave existing remote pack blocks and segments immutable: unchanged files keep pointing to their original `remoteObjectId` / `packOffset` / `segments[]`, so only new or edited files are encrypted and uploaded. Locked files on disk are wrapped as their raw ciphertext inside the `sync-blob` layer, so the sync engine never needs item lock passwords to upload or download locked items.

### 4.1 Config Backup & Safe Restore

When `syncVaultConfig` is enabled (default `true`), safe files inside the vault config folder (for example `.obsidian/app.json`, `themes/`, `snippets/`, and `plugins/<other>/`) are included in remote sync and stored under the encrypted `SyncManifest`, which also records `configDir` so restores remap cleanly if a target vault uses a different config folder name.

Always excluded from both backup and restore:
- `<configDir>/plugins/astralsync/` (plugin `data.json`, tokens, backups, base snapshots, exports)
- `<configDir>/workspace.json`, `<configDir>/workspace-mobile.json`, `<configDir>/obsidian.json`
- `<configDir>/cache/`, `node_modules/`, `*.log`, `*.tmp`, `.DS_Store`, `Thumbs.db`
- Absolute paths, Windows drive letters (`C:/...`), and `..` traversal segments

Local vault locking (`Lock` on Home) never encrypts `<configDir>/` on disk.

## 5. Offline Decryption

Use `scripts/offline-decrypt.mjs` (zero dependency on Obsidian; requires only Node.js + `libsodium-wrappers-sumo`):

```bash
node scripts/offline-decrypt.mjs <input-file> [output-file]
node scripts/offline-decrypt.mjs obj/<id>.asb --extract-pack <out-dir> --vault-header astralsync.vault.json
```

Prompts for the password (hidden input when run in a TTY, or `--password-stdin` for automation/tests). Works on ASCII-armored `.md` files, raw binary `.asenc`/`.asb`/`.asm` files, `.asexport` archives (`--extract-export`), and `ASPK` multi-file sync blocks (`--extract-pack`) with `--vault-header astralsync.vault.json`.

## 6. Test Vectors

Deterministic test vectors generated using fixed test nonces/salts (for interoperability verification only — **never** reuse nonces/salts in production!) are stored in `docs/TEST_VECTORS.json` and verified by `tests/crypto.test.mjs`.
