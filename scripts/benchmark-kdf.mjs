/**
 * Benchmarks Argon2id (libsodium-wrappers-sumo WASM) on the current device.
 */
import os from "node:os";
import sodium from "libsodium-wrappers-sumo";

async function runCase(memMiB, opsLimit) {
  const memLimit = memMiB * 1024 * 1024;
  const salt = sodium.randombytes_buf(16);
  const pw = new TextEncoder().encode("astralsync-kdf-benchmark");
  const start = performance.now();
  const key = sodium.crypto_pwhash(
    32,
    pw,
    salt,
    opsLimit,
    memLimit,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
  const elapsedMs = performance.now() - start;
  sodium.memzero(key);
  sodium.memzero(pw);
  return { memMiB, opsLimit, elapsedMs: Number(elapsedMs.toFixed(1)) };
}

async function main() {
  await sodium.ready;
  const cases = [
    [64, 3], // AstralSync default target
    [64, 2],
    [32, 3],
    [16, 2],
  ];
  console.log(`Platform: ${os.platform()} ${os.arch()} | Node ${process.version}`);
  console.log(`Total RAM: ${(os.totalmem() / 1048576).toFixed(0)} MiB`);
  for (const [mem, ops] of cases) {
    try {
      const r = await runCase(mem, ops);
      console.log(`Argon2id ${r.memMiB} MiB, ops=${r.opsLimit}: ${r.elapsedMs} ms`);
    } catch (err) {
      console.log(`Argon2id ${mem} MiB, ops=${ops}: FAILED (${err.message})`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
