// Test barrel re-exporting production TypeScript modules cleanly for `node --test`.
export * from "../src/types";
export * from "../src/crypto/encoding";
export * from "../src/crypto/envelope";
export * from "../src/crypto/export-archive";
export * from "../src/crypto/pack";
export * from "../src/lock/background-lock";
export * from "../src/lock/lock-manager";
export * from "../src/diff/text-diff";
export * from "../src/sync/manifest";
export * from "../src/sync/http";
export * from "../src/sync/engine";
export * from "../src/sync/providers/types";
export * from "../src/sync/providers/github";
export * from "../src/sync/providers/gdrive";
export * from "../src/sync/providers/memory";
export * from "../src/ui/boot-gate";
