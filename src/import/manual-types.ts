import { z } from "zod";

const position = z.number().int().nonnegative();

export const manualStartsSchema = z.array(z.discriminatedUnion("action", [
  z.strictObject({ position, action: z.literal("new") }),
  z.strictObject({ position, action: z.literal("recapture"), code: z.string().max(64) }),
  z.strictObject({ position, action: z.literal("ignore") }),
]));

export type ManualStart = z.infer<typeof manualStartsSchema>[number];

export type ManualMatch = {
  recordId: string;
  code: string;
  name: string;
  image: string | null;
};

export type ManualGroup = {
  start: ManualStart;
  count: number;
  error?: string;
  match?: ManualMatch;
};

export type ManualBatchState =
  | "preparing" | "empty" | "failed" | "editing" | "reviewed"
  | "applying" | "retry" | "done" | "cancelled";

export type ManualBatchView = {
  state: ManualBatchState;
  revision: number;
  count: number;
  starts: ManualStart[];
  groups: ManualGroup[] | null;
  error: string | null;
};

export function groupManualStarts(starts: ManualStart[], count: number): ManualGroup[] {
  return starts.map((start, index) => {
    const size = (starts[index + 1]?.position ?? count) - start.position;
    return {
      start,
      count: size,
      ...(index === 0 && start.position !== 0 ? { error: "first_photo" }
        : start.action === "new" && size < 4 ? { error: "four_photos" } : {}),
    };
  });
}
