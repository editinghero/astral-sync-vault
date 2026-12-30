# Argon2id Benchmarks

Measured with `node scripts/benchmark-kdf.mjs` (`libsodium-wrappers-sumo` 0.9.0, single-threaded WASM):

- Device: Android `aarch64` (Termux), Node `v26.4.0`, `7495 MiB` RAM

| Memory | Iterations | Time |
|---|---|---|
| 64 MiB | 3 (default) | 338.2 ms |
| 64 MiB | 2 | 183.3 ms |
| 32 MiB | 3 | 137.6 ms |
| 16 MiB | 2 | 43.6 ms |

Not yet measured inside Obsidian Desktop Electron, iOS WebKit, or lower-RAM Android WebViews. If 64 MiB causes stalls or OOM on a specific phone, lower memory under **Settings > Advanced**.
