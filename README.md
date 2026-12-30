# AstralSync

A private journal plugin for Obsidian (desktop and mobile) that encrypts notes, folders, and smaller attachments locally with Argon2id and XChaCha20-Poly1305, and optionally syncs backups to a private GitHub repository or Google Drive.

Sync is optional and works strictly with your own account (no AstralSync servers, telemetry, or subscriptions).

> Status: early prototype. It has not had an independent security review. Test locking, syncing, and offline recovery on a throwaway vault before using it for notes you cannot afford to lose.

## Should You Enable Encryption?

For most people, **a private GitHub repository or private Google Drive folder already gives baseline privacy** from the public.

Enable AstralSync encryption (and encrypted backup uploads) primarily for **general notes and journals** when you want an extra layer so the cloud host cannot read your note contents.

Before turning it on, know the downsides:

- **Large files and databases do not encrypt well on mobile.** Obsidian plugins load whole files into memory in WebView, so AstralSync defaults to a **15 MiB per-file limit** for mobile (Android/iOS) and low-RAM safety. You can raise this in **Settings > Max file size for encryption (MiB)** (`1-200 MiB`, mainly for Desktop). Files above the limit are **skipped without canceling the run** and listed in a warning box and modal (never uploaded unencrypted).
- **Forgotten passwords mean permanent data loss.** There is no reset button or recovery key service.
- **Encrypted images and PDFs cannot display inline** inside Obsidian's built-in viewer while locked on disk; use **Unlock**, **Remove lock**, or `scripts/offline-decrypt.mjs` to view them.
- **Search, links, and tags** inside locked files are not indexed by Obsidian while encrypted.
- **Local names stay visible.** Local file and folder names are not encrypted on disk so Obsidian links keep working.

## Features

- **Manual encryption and locking** via `libsodium-wrappers-sumo` (Argon2id `64 MiB`, `3` iterations + XChaCha20-Poly1305-IETF with random 24-byte nonces and 1 MiB authenticated chunks). No background or idle auto-lock timers run automatically.
- **Vault Lock / Unlock and closeable master password page:** Tap **Lock** at the top of **AstralSync Home** to encrypt unlocked vault files on disk with a live progress bar. The master password page has a **Close** button (and Escape dismissal when not decrypting) and can be reopened anytime from Home, the File Explorer strip, or the command palette (**Open master password / Unlock vault**). Entering the password shows a live progress bar while decrypting vault-locked files.
- **Per-note, per-folder, and vault locks** with custom passwords supported. Unlocking the vault or a folder does not unlock items that have their own password.
- **Block-packed encrypted sync:** On initial upload, files `<= 7 MiB` are packed into `7-8 MiB` encrypted `ASPK` + `ASENC` blocks (raw binary, no base64 inflation) and files `> 7 MiB` (up to the configured limit) are split into `<= 7 MiB` encrypted segments with BLAKE2b-256 verification. Subsequent **Push** runs only encrypt and upload new or changed files (unchanged siblings in existing blocks stay referenced in-place; deletions only update the encrypted manifest; no-op pushes skip creating empty commits).
- **Live progress bars** during Setup (key derivation only — Setup never uploads automatically), vault Lock/Unlock, and Push/Pull (including per-block upload progress).
- **Responsive oversized-file warnings:** Files exceeding the configured limit are skipped without aborting Push, Lock, or Unlock, and listed with exact sizes in a word-wrapping warning box on Home (with **View all** and **Dismiss**) and a modal explaining what to do.
- **In-place editing** inside Obsidian's regular editor. Locked notes and folders stay blocked from opening (Explorer, Quick Switcher, Search, links) until unlocked.
- **Diff review and three-way merge** before applying remote changes, with automatic backups before overwrites, confirmations for deletions and large replacements, and conflict copies when edits overlap. Base snapshots for 3-way merge are stored only for Markdown (`.md`) files.
- **GitHub sync** (manual **Push** / **Pull**, private repo, 30s cooldown, rate-limit handling, commit history limit defaulting to `7` commits, and restore from older commits).
- **Google Drive sync** (`drive.file` scope with your own OAuth client, incremental `changes.list` polling roughly every 15s when primary, resumable uploads for files over 4 MiB, exponential backoff).
- **Offline recovery** with `.asexport` archives and a standalone decrypt script (`scripts/offline-decrypt.mjs`) that does not require Obsidian, including `--extract-pack` for `ASPK` sync blocks.

## Installation

Once listed in the Obsidian directory, install it from **Settings > Community plugins > Browse**.

To install manually from a GitHub release (or local build):

1. Download `manifest.json`, `main.js`, and `styles.css`.
2. Copy them into `<your-vault>/.obsidian/plugins/astralsync/` (or your custom Obsidian config folder).
3. Enable **AstralSync** under **Settings > Community plugins**.

## Getting Started

1. On first load, the 3-step setup wizard opens automatically.
2. Pick **GitHub**, **Google Drive**, or **Local only**.
3. Choose **Use encrypted backup** (sets a master password) or **Not encrypted** (no launch password; you can still lock specific notes, folders, or the vault locally).
4. Tap **Finish**. Setup shows a progress bar while deriving the master key verifier and **never uploads files automatically**. It opens **AstralSync Home** right away so you can tap **Push** or **Lock** manually when ready.
5. On later launches, the closeable master password page (3 tries, then a 1-minute lockout) unlocks sync keys and decrypts vault-locked files with a live progress bar, followed by **Edit**, **Pull**, and **Read-only** mode selection if enabled.

Full instructions for GitHub fine-grained tokens, GitHub App Device Flow, Google Drive OAuth, and recovery are in [docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md).

## Network Endpoints, Permissions, and Data Handling

AstralSync sends network requests only when you configure and use sync:

- **GitHub**: `https://api.github.com`, `https://github.com/login/device/code`, `https://github.com/login/oauth/access_token` (authentication, repo list, push/pull, commit history).
- **Google Drive**: `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`, `https://www.googleapis.com/drive/v3`, `https://www.googleapis.com/upload/drive/v3` (OAuth and `drive.file` storage).

No data is sent anywhere else. GitHub tokens are stored via Obsidian's encrypted Keychain (`SecretStorage`) rather than plaintext in `data.json`, and Google Drive OAuth tokens are saved locally in plugin `data.json`; all credentials are excluded from sync payloads.

Why the plugin uses two flagged browser/Obsidian APIs:

- **Vault file listing (`vault.getFiles`)**: required to find notes to encrypt, lock, export, and compare against remote sync manifests.
- **Clipboard write (`navigator.clipboard.writeText`)**: write-only, triggered only when you tap **Copy code** during GitHub Device Flow login or **Get login URL** in Google Drive setup. AstralSync never reads the clipboard.

## Offline Decryption

Requires Node.js and `libsodium-wrappers-sumo`:

```bash
# Locked Markdown note or attachment
node scripts/offline-decrypt.mjs path/to/note.md recovered.md

# Remote single-file sync blob or manifest (using astralsync.vault.json from your repo)
node scripts/offline-decrypt.mjs obj/<id>.asb recovered.bin --vault-header astralsync.vault.json

# Remote ASPK multi-file pack block (extracts all packed files preserving paths)
node scripts/offline-decrypt.mjs obj/<id>.asb --extract-pack ./recovered-files --vault-header astralsync.vault.json

# Export archive (.asexport)
node scripts/offline-decrypt.mjs backup.asexport --extract-export ./recovered-vault
```

## Limitations

- **Default 15 MiB per-file limit on mobile (Android/iOS).** Obsidian plugins buffer entire files in WebView memory. You can raise **Max file size for encryption (MiB)** (`1-200 MiB`) in Settings on Desktop, but raising it on mobile or low-RAM devices risks crashing Obsidian. Files above the limit are skipped with a warning and are never silently uploaded unencrypted.
- **Manual locking only.** No background or idle auto-lock timers run. Tap **Lock** on Home before leaving your device unattended if you want files encrypted on disk.
- **Forgotten passwords cannot be recovered.**
- **Local file and folder names are not encrypted on disk** so Obsidian links and backlinks keep working. Use neutral names for sensitive notes and folders. (Remote filenames in GitHub/Drive are replaced with random IDs when encrypted backup is enabled.)
- **Encrypted binary attachments (images, PDFs)** stay unreadable to Obsidian's built-in viewer while locked on disk; use **Unlock**, **Remove lock**, or `scripts/offline-decrypt.mjs` to open them.
- **Other plugins, File Recovery, search caches, and OS backups** may retain copies of unlocked text. In-place editing intercepts `Vault.read`/`cachedRead`/`modify`/`process` for Markdown files, so other installed plugins reading an unlocked note can see plaintext.
- **No biometrics on Android/iOS** in this version because community plugins cannot enforce biometric-only fallback inside Capacitor WebView.
- **No Proton Drive** in this version.
- **Do not run another sync tool** (Obsidian Sync, iCloud, Dropbox, Syncthing, Git) on the same vault.
- **GitHub history trimming is not secure erasure.** Remote caches or garbage collection may keep old objects temporarily.
- **Local master password gate is not protection against root/ADB/DevTools.** Only disk encryption of locked files protects data if someone controls the device.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
node scripts/benchmark-kdf.mjs
```

Docs:
- [docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md) — provider setup, usage, and recovery
- [docs/FORMAT_SPEC.md](docs/FORMAT_SPEC.md) — `ASENC` envelope format specification
- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) — threat model and trade-offs
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — Argon2id timings measured on ARM64 Android
- [docs/TEST_VECTORS.md](docs/TEST_VECTORS.md) / [docs/TEST_VECTORS.json](docs/TEST_VECTORS.json) — deterministic test vectors
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — bundled dependency attribution

## License

MIT. See [LICENSE](LICENSE). Third-party attribution is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
