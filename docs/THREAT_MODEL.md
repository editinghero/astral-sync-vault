# Threat Model

AstralSync has not had an independent security audit. Treat it as an early prototype until you have verified recovery on your own devices.

## What Is Protected

- Contents of locally locked notes, folders, vaults, and attachments on disk (`ASENC` v1, Argon2id + XChaCha20-Poly1305-IETF).
- Contents of every uploaded file (locked and unlocked) when encrypted backup is enabled. Files that are both locally locked and uploaded with encrypted backup get **two independent encryption layers** (`sync-blob` wrapping `lock-payload`). Using a separate custom password for locked items keeps them unreadable even if the master sync password is compromised (reusing the same password for both does not add offline brute-force resistance).
- Remote filenames, folder layout, device IDs/names, revision metadata, and lock keyring inside encrypted sync manifests.
- Passwords and raw data encryption keys (never written to disk or synced; only salts, KDF parameters, and wrapped DEKs are stored).

## Risks and Trade-offs

- **Remote host (GitHub / Google Drive)**: with encrypted backup enabled, the host sees ciphertext envelopes with random names and sync timing. Initial uploads group files `<= 7 MiB` into `7-8 MiB` `ASPK` pack blocks and split larger files into `<= 7 MiB` segments, hiding individual file counts and sizes inside each block; later delta pushes upload only new or edited files, which still reveals approximate changed-payload sizes. In unencrypted backup mode, unlocked files are uploaded as-is while individually locked files remain ciphertext.
- **Local disk when locked**: file contents of locked items are ciphertext, but local filenames and folder names stay visible so Obsidian links and backlinks keep working. Locking and unlocking are manual only (no background or idle auto-lock timers run).
- **Tampering and truncation**: every 1 MiB chunk is authenticated with XChaCha20-Poly1305. AAD binds the magic bytes, full JSON header (`purpose`, `scopeId`, `chunkCount`, KDF parameters), chunk index, and final-chunk flag. Trailing bytes are rejected. `ASPK` packs and `segments[]` are additionally verified against exact byte lengths and BLAKE2b-256 hashes inside the encrypted manifest. Someone with write access to the remote can still delete ciphertext or replay older valid revisions.
- **Offline password guessing**: Argon2id defaults to `64 MiB` and `3` iterations. The UI lockout (3 tries, 60s wait) slows casual device attempts only; weak passwords can still be guessed offline. Forgotten passwords cannot be recovered.
- **While unlocked in Obsidian**: plaintext and keys exist in memory. Because editing runs inside Obsidian's normal editor via `Vault.read`/`cachedRead`/`modify`/`process`, other installed plugins that call `Vault.read` on an unlocked note can read its plaintext. `MetadataCache` reads raw disk bytes, so outgoing links inside locked files are not indexed while encrypted.
- **OS backups, caches, and other sync tools**: Obsidian File Recovery, search indexes, keyboard caches, and external sync tools (iCloud, Syncthing, Dropbox, Obsidian Sync, Git) can retain plaintext copies.
- **Optional launch screen lock vs disk encryption**: by default, the master password page only appears when the vault is locked. If the user enables **Require master password on launch (screen lock)** while files remain unencrypted on disk, it acts only as a UI screen lock — files remain plaintext until the user taps **Lock**.
- **Obsidian config backup**: when config sync is enabled (default `true`), Obsidian settings, themes, snippets, and other plugins are included in remote sync (encrypted inside `sync-blob` blocks when encrypted backup is on; never encrypted locally on disk). Note that other installed plugins' `data.json` files may contain tokens or API keys, so avoid enabling unencrypted backup if you sync plugins containing secrets. AstralSync's own `plugins/astralsync/` directory, `workspace*.json`, `obsidian.json`, caches, logs, and `node_modules/` are always excluded.
- **Device/ADB/root access**: the closeable master password page cannot stop someone with root, ADB, or DevTools access from editing plugin code or disabling the plugin. Actual disk encryption of locked files (triggered manually via **Lock**) is what protects file contents at rest.
- **Local tokens**: GitHub PATs and refresh tokens are stored via Obsidian's encrypted Keychain (`SecretStorage`), migrated out of plaintext `data.json`. Google Drive OAuth tokens sit in `.obsidian/plugins/astralsync/data.json` on local disk. All tokens are excluded from sync.
- **GitHub history trimming**: rewriting branch refs via GraphQL `updateRefs` with `beforeOid` prevents blind force-push overwrites, but GitHub may retain unreachable objects temporarily. It is not secure erasure.

## Out of Scope

- **Streaming encryption for huge single files**: AstralSync buffers files in memory because Obsidian's adapter does not expose streaming encryption. The default limit is `15 MiB` for mobile (Android/iOS) and low-RAM safety (user-overridable `1-200 MiB` in Settings for Desktop). Oversized files are skipped with a warning and are never uploaded unencrypted.
- **Background or idle auto-locking**: locking, unlocking, encryption, and decryption are strictly manual.
- **Password recovery or password rotation** (the `keySlots[]` array leaves room for rotation later).
- **Hiding local filenames on disk**.
- **Inline viewing of encrypted images/PDFs** inside Obsidian's native viewers (they read raw disk bytes directly).
- **Biometric unlock on Android/iOS** (community plugins cannot exclude device PIN/pattern fallback).
- **Compromised operating systems or malicious installed plugins**.
