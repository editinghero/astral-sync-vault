import { DEFAULT_BACKGROUND_AUTO_LOCK_MINUTES } from "../types";

export function normalizeBackgroundAutoLockMinutes(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_BACKGROUND_AUTO_LOCK_MINUTES;
  }
  return Math.max(0, Math.floor(value));
}

export function isBackgroundLockDue(
  lastBackgroundAt: number | undefined,
  nowMs: number,
  autoLockMinutes: number | undefined,
): boolean {
  const mins = normalizeBackgroundAutoLockMinutes(autoLockMinutes);
  if (mins <= 0) return false;
  if (!lastBackgroundAt || lastBackgroundAt <= 0) return false;
  return nowMs - lastBackgroundAt >= mins * 60_000;
}

export function getBackgroundLockRemainingMs(
  lastBackgroundAt: number | undefined,
  nowMs: number,
  autoLockMinutes: number | undefined,
): number {
  const mins = normalizeBackgroundAutoLockMinutes(autoLockMinutes);
  if (mins <= 0 || !lastBackgroundAt || lastBackgroundAt <= 0) return 0;
  return Math.max(0, lastBackgroundAt + mins * 60_000 - nowMs);
}
