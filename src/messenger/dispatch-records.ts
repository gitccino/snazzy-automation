import { z } from "zod";
import { validDay } from "./parser";
import { dispatchStages } from "./dispatch-stage";

export const recordSortColumns = [
  "productId", "methodId", "stage", "scheduledAt", "claimedBy", "completedAt", "recordedAt",
] as const;

export const dispatchRecordsQuery = z.object({
  search: z.string().trim().max(100).default(""),
  day: z.string().refine(validDay).optional(),
  methods: z.array(z.string().min(1).max(40)).max(20).default([]),
  stages: z.array(z.enum(dispatchStages)).max(dispatchStages.length).default([]),
  sort: z.enum(recordSortColumns).default("recordedAt"),
  direction: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(0).max(Math.floor(Number.MAX_SAFE_INTEGER / 50)).default(0),
  size: z.coerce.number().int().min(1).max(50).default(20),
});

export type DispatchRecordsQuery = z.output<typeof dispatchRecordsQuery>;
