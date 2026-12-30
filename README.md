# AstralSync

A private journal plugin for Obsidian (desktop and mobile) that encrypts notes, folders, and attachments locally with Argon2id and XChaCha20-Poly1305, and optionally syncs encrypted backups to a private GitHub repository or Google Drive.

Sync is optional and works strictly with your own account (no AstralSync servers, telemetry, or subscriptions).

> Status: early prototype (`0.1.0`). It has not had an independent security review. Test locking, syncing, and offline recovery on a throwaway vault before using it for notes you cannot afford to lose.

## Features

- **Selective local encryption** via `libsodium-wrappers-sumo` (Argon2id `64 MiB`, `3` iterations + XChaCha20-Poly1305-IETF with random 24-byte nonces and 1 MiB chunks).
- **Per-note, per-folder, and vault locks** with custom passwords supported. Unlocking a folder or vault does not unlock items that have their own password.
- **In-place editing** inside Obsidian's regular editor. Locked notes and folders stay blocked from opening (Explorer, Quick Switcher, Search, links) until unlocked.
- **Mandatory launch password for encrypted backups** (3 attempts, then a 1-minute persistent lockout). Unlocks sync keys only; items explicitly marked locked stay locked.
- **Diff review and three-way merge** before applying remote changes, with automatic backups before overwrites, confirmations for deletions and large replacements, and conflict copies when edits overlap.
- **GitHub sync** (manual **Push** / **Pull**, private repo, 30s cooldown, rate-limit handling, commit history limit defaulting to `7` commits, and restore from older commits).
- **Google Drive sync** (`drive.file` scope with your own OAuth client, incremental `changes.list` polling roughly every 15s when primary, exponential backoff).
- **Offline recovery** with `.asexport` archives and a standalone decrypt script (`scripts/offline-decrypt.mjs`) that does not require Obsidian.

## Installation

Once listed in the Obsidian directory, install it from **Settings > Community plugins > Browse**.

To install manually from a GitHub release (or local build):

1. Download `manifest.json`, `main.js`, and `styles.css`.
2. Copy them into `<your-vault>/.obsidian/plugins/astralsync/`.
3. Enable **AstralSync** under **Settings > Community plugins**.

## Getting Started

1. On first load, the 3-step setup wizard opens automatically.
2. Pick **GitHub**, **Google Drive**, or **Local only**.
3. Choose **Use encrypted backup** (sets a master password asked on every launch for sync encryption) or **Not encrypted** (no launch password; you can still lock specific notes or folders locally).
4. After setup, every launch shows **Edit**, **Pull**, and **Read-only** (Read-only blocks editing and sync).

Full instructions for GitHub fine-grained tokens, GitHub App Device Flow, Google Drive OAuth, and recovery are in [docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md).

## Network Endpoints and Data Handling

AstralSync sends network requests only when you configure and use sync:

- **GitHub**: `https://api.github.com`, `https://github.com/login/device/code`, `https://github.com/login/oauth/access_token` (authentication, repo list, push/pull, commit history).
- **Google Drive**: `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`, `https://www.googleapis.com/drive/v3`, `https://www.googleapis.com/upload/drive/v3` (OAuth and `drive.file` storage).

No data is sent anywhere else. Tokens are saved locally in Obsidian's plugin `data.json` and excluded from sync payloads.

## Offline Decryption

Requires Node.js and `libsodium-wrappers-sumo`:

```bash
# Locked Markdown note or attachment
node scripts/offline-decrypt.mjs path/to/note.md recovered.md

# Remote sync blob or manifest (using astralsync.vault.json from your repo)
node scripts/offline-decrypt.mjs obj/<id>.asb recovered.bin --vault-header astralsync.vault.json

# Export archive (.asexport)
node scripts/offline-decrypt.mjs backup.asexport --extract-export ./recovered-vault
```

## Limitations

- **Forgotten passwords cannot be recovered.**
- **Local file and folder names are not encrypted on disk** so Obsidian links and backlinks keep working. Use neutral names for sensitive notes and folders. (Remote filenames in GitHub/Drive are replaced with random IDs when encrypted backup is enabled.)
- **Other plugins, File Recovery, search caches, and OS backups** may retain copies of unlocked text. In-place editing intercepts `Vault.read`/`cachedRead`/`modify`/`process`, so other installed plugins reading an unlocked note can see plaintext.
- **No biometrics on Android/iOS** in this version because community plugins cannot enforce biometric-only fallback inside Capacitor WebView.
- **No Proton Drive** in this version.
- **Do not run another sync tool** (Obsidian Sync, iCloud, Dropbox, Syncthing, Git) on the same vault.
- **GitHub history trimming is not secure erasure.** Remote caches or garbage collection may keep old objects temporarily.
- **Local boot lock is not protection against root/ADB/DevTools.** Only disk encryption of locked notes/folders protects data if someone controls the device.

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

## License

MIT. See [LICENSE](LICENSE). Bundles `libsodium-wrappers-sumo` (ISC License, Frank Denis).
