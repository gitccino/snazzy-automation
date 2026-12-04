import { z } from "zod";
import type { CaptureCutoff } from "../settings/schema";

const captureTimestamp = z.iso.datetime({ offset: true });

function submillisecondDigits(value: string): string {
  return (value.match(/\.(\d+)/)?.[1] ?? "").slice(3).replace(/0+$/, "");
}

export function isCaptureEligible(captureAt: string | null, cutoff: CaptureCutoff): boolean {
  if (!cutoff) return true;
  if (captureAt === null) return false;
  if (cutoff.mode === "legacy-inclusive") return captureAt >= cutoff.instant;

  if (!captureTimestamp.safeParse(captureAt).success) return false;
  const captured = Date.parse(captureAt);
  const boundary = Date.parse(cutoff.instant);
  if (!Number.isFinite(captured) || !Number.isFinite(boundary)) return false;
  return captured === boundary
    ? submillisecondDigits(captureAt) > submillisecondDigits(cutoff.instant)
    : captured > boundary;
}
