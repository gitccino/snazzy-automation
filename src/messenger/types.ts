export type MessengerCommand =
  | {
      type: "mess-register";
      productId: string;
      scheduledAt: string;
      scheduleType: "Immediate" | "Scheduled";
    }
  | { type: "delivery-register"; productId: string; methodId?: "pickup" }
  | { type: "mess-overview"; day: string; page: number };
export type MessengerInput =
  | { ok: true; command: MessengerCommand }
  | { ok: false; code: "invalid_messenger_command" | "invalid_pickup_command" | "multiple_pickup_product_ids" };
export type DeliveryConnection = {
  baseId: string;
  productsTableId: string;
  deliveriesTableId: string;
};
export interface Delivery {
  version?: number;
  completionEventId?: string;
  id: string;
  recordId: string;
  productRecordId: string;
  productId: string;
  scheduledAt: string;
  registeredAt: string;
  scheduleType: "Immediate" | "Scheduled";
  responsibleUserId: string;
  responsibleName: string;
  sourceGroupId: string;
  sourceMessageId: string;
  sourceEventId: string;
  quoteToken: string | null;
  status: "Pending" | "Done";
  completedAt: string | null;
  completedByUserId: string | null;
  completedByName: string | null;
}
export type CreateDelivery = Omit<
  Delivery,
  | "recordId"
  | "version"
  | "completionEventId"
  | "status"
  | "completedAt"
  | "completedByUserId"
  | "completedByName"
>;
export type Completion = { at: string; userId: string; name: string };
export type MessengerAction = { kind: "complete" | "quote"; token: string };
export type ActionBinding = {
  // Absent on legacy tokens: groupId/day also identify the source task.
  sourceGroupId?: string;
  scheduledDay?: string;
  completionCycle?: string | null;
  dispatchVersion?: number;
  token: string;
  kind: "complete" | "quote";
  deliveryId: string;
  recordId: string;
  groupId: string; // Chat receiving the card.
  day: string; // Overview day; scheduledDay binds the delivery date.
  page: number;
  connection: DeliveryConnection;
};
export type Overview = {
  day: string;
  page: number;
  total: number;
  done: number;
  todayTotal: number;
  groupNames?: Record<string, string>;
  items: Delivery[];
  actions: Record<string, { quote: string | null; complete: string | null }>;
};
export type MessengerResult =
  | { kind: "silent" }
  | { kind: "overview"; overview: Overview }
  | { kind: "text"; text: string }
  | { kind: "quote"; text: string; quoteToken: string };
export type RegistrationIntent = {
  id: string;
  phase: "prepared" | "dispatched" | "observed";
  recordId: string | null;
  delivery: CreateDelivery;
  connection: DeliveryConnection;
  day: string;
};
export type CompletionIntent = {
  completionEventId?: string;
  previousObservedIntentId?: string | null;
  id: string;
  phase: "prepared" | "dispatched" | "observed";
  recordId: string;
  deliveryId: string;
  groupId: string;
  connection: DeliveryConnection;
  completion: Completion;
};
export interface MessengerDeps {
  legacyConnection?: DeliveryConnection;
  dispatch?: ReturnType<typeof import("./dispatch-store").createDispatchStore>;
  connection: DeliveryConnection;
  airtable: ReturnType<typeof import("./airtable").createMessengerAirtable>;
  repo: ReturnType<typeof import("./repository").createMessengerRepository>;
  clock: import("../shared/time").Clock;
  ids: import("../shared/ids").IdGenerator;
  groupName?(groupId: string): Promise<string>;
  profile(groupId: string, userId: string): Promise<{ displayName: string }>;
  currentPolicy(): Promise<{
    allowedGroupIds: string[];
    completionUserIds: string[];
    connection: DeliveryConnection | null;
  }>;
}
