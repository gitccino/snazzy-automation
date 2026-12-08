export const inventoryStatusCommands = { reserve: "Reserve", trade: "Trade", rent: "Rent" } as const;

export type InventoryStatusCommand = keyof typeof inventoryStatusCommands;

export function isWritableInventoryStatus(status: string): boolean {
  return status === "In" || status === "Out" || Object.values(inventoryStatusCommands).some(value => value === status);
}
