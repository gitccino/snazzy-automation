export const dispatchStages = ["waiting", "preparing", "ready", "sent"] as const;
export type DispatchStage = (typeof dispatchStages)[number];

export function canMoveDispatchStage(from: DispatchStage, to: string): to is DispatchStage {
  const target = dispatchStages.findIndex((stage) => stage === to);
  return target >= 0 && Math.abs(target - dispatchStages.indexOf(from)) === 1;
}
