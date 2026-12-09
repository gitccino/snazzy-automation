export const dispatchStages = ["waiting", "preparing", "ready", "sent"] as const;
export type DispatchStage = (typeof dispatchStages)[number];
