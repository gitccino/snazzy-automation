import { env } from "cloudflare:test";
import { expect, it, vi, beforeEach } from "vitest";
import {
  getOverview,
  registerDelivery,
  handleMessengerAction,
} from "../../src/messenger/service";
import { createMessengerRepository } from "../../src/messenger/repository";
import type { Delivery, MessengerDeps } from "../../src/messenger/types";
import { bangkokDay } from "../../src/messenger/parser";
import { connection, delivery, input } from "./fixtures";
beforeEach(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await db.batch([
    db.prepare("DELETE FROM messenger_write_intents"),
    db.prepare("DELETE FROM messenger_action_tokens"),
  ]);
});
export function setup(initial: Delivery[] = []) {
  const rows = structuredClone(initial);
  let seq = 0;
  const api = {
    findProduct: vi.fn(async () => ({ recordId: "recProduct" })),
    findBySourceEvent: vi.fn(
      async (e: string) => rows.find((d) => d.sourceEventId === e) ?? null,
    ),
    findDuplicate: vi.fn(
      async (g: string, _day: string, p: string) =>
        rows.find((d) => d.sourceGroupId === g && d.productId === p) ?? null,
    ),
    get: vi.fn(async (r: string) =>
      structuredClone(rows.find((d) => d.recordId === r) ?? null),
    ),
    list: vi.fn(async () => structuredClone(rows)),
    listOverview: vi.fn(async (groups: string[], day: string) => structuredClone(rows.filter(d => groups.includes(d.sourceGroupId) && (bangkokDay(Date.parse(d.scheduledAt)) === day || d.status === "Pending")))),
    create: vi.fn(async (d: typeof input) => {
      const row = {
        ...d,
        recordId: "recNew",
        status: "Pending" as const,
        completedAt: null,
        completedByUserId: null,
        completedByName: null,
      };
      rows.push(row);
      return structuredClone(row);
    }),
    complete: vi.fn(
      async (r: string, c: { at: string; userId: string; name: string }) => {
        const d = rows.find((d) => d.recordId === r)!;
        Object.assign(d, {
          status: "Done",
          completedAt: c.at,
          completedByUserId: c.userId,
          completedByName: c.name,
        });
        return structuredClone(d);
      },
    ),
  };
  const policy = {
    allowedGroupIds: ["C1"],
    completionUserIds: ["book"],
    connection,
  };
  const deps: MessengerDeps = {
    connection,
    airtable: api,
    repo: createMessengerRepository((env as unknown as { DB: D1Database }).DB),
    clock: { now: () => new Date("2026-11-14T04:00:00Z") },
    ids: { next: () => `token-${++seq}` },
    profile: vi.fn(async () => ({ displayName: "เจ" })),
    currentPolicy: async () => policy,
  };
  return { rows, api, deps, policy };
}
const command = {
  type: "mess-register" as const,
  productId: "A-2",
  scheduledAt: input.scheduledAt,
  scheduleType: "Scheduled" as const,
};
const source = {
  eventId: "e1",
  messageId: "m1",
  timestamp: Date.parse(input.registeredAt),
  quoteToken: "private-quote",
  groupId: "C1",
  userId: "staff",
};
it("registers sender identity and does not duplicate a redelivered event", async () => {
  const { deps, rows, api } = setup();
  await registerDelivery(command, source, deps);
  await registerDelivery(command, source, deps);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    responsibleUserId: "staff",
    responsibleName: "เจ",
    registeredAt: input.registeredAt,
  });
  expect(api.create).toHaveBeenCalledTimes(1);
});
it("reconciles timeout-after-success without another create", async () => {
  const { deps, api, rows } = setup();
  api.create.mockImplementationOnce(async (d) => {
    rows.push({ ...delivery, ...d });
    throw new Error("timeout");
  });
  await registerDelivery(command, source, deps);
  await registerDelivery(command, source, deps);
  expect(api.create).toHaveBeenCalledTimes(1);
});
it("does not retry an ambiguous create even when reconciliation finds nothing", async () => {
  const { deps, api } = setup();
  api.create.mockRejectedValue(new Error("timeout"));
  expect(await registerDelivery(command, source, deps)).toMatchObject({
    kind: "text",
    text: expect.stringContaining("ยังยืนยัน"),
  });
  await registerDelivery(command, source, deps);
  expect(api.create).toHaveBeenCalledTimes(1);
});
it("fails profile lookup before writes", async () => {
  const { deps, api } = setup();
  deps.profile = async () => {
    throw new Error("profile unavailable");
  };
  await expect(registerDelivery(command, source, deps)).rejects.toThrow();
  expect(api.create).not.toHaveBeenCalled();
});
it("retains Done among Pending in chronological order and computes all page totals", async () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({
    ...delivery,
    id: `d${i}`,
    recordId: `r${i}`,
    productId: `A-${i + 1}`,
    status: i % 2 === 0 ? ("Done" as const) : ("Pending" as const),
    completedAt: i % 2 === 0 ? "2026-11-14T03:00:00Z" : null,
    completedByUserId: i % 2 === 0 ? "book" : null,
    completedByName: i % 2 === 0 ? "Book" : null,
  }));
  const { deps } = setup(rows.reverse());
  const result = await getOverview("2026-11-14", 1, "C1", deps);
  expect(result).toMatchObject({
    kind: "overview",
    overview: { total: 7, done: 4 },
  });
  if (result.kind === "overview")
    expect(result.overview.items.map((d) => d.productId)).toEqual([
      "A-1",
      "A-2",
      "A-3",
      "A-4",
      "A-5",
    ]);
});
it("marks done only once and keeps it in every fresh overview including all-Done days", async () => {
  const { deps, api, rows } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  const action = {
    kind: "complete" as const,
    token: view.overview.actions[delivery.id]!.complete!,
  };
  await Promise.all([
    handleMessengerAction(action, { groupId: "C1", userId: "book" }, deps),
    handleMessengerAction(action, { groupId: "C1", userId: "book" }, deps),
  ]);
  expect(api.complete).toHaveBeenCalledTimes(1);
  expect(rows[0]!.completedByUserId).toBe("book");
  const fresh = await getOverview("2026-11-14", 1, "C1", deps);
  expect(fresh).toMatchObject({
    kind: "overview",
    overview: { total: 1, done: 1, items: [{ status: "Done" }] },
  });
});
it("rejects old-card revoked users, cross-group actions and changed connections", async () => {
  const { deps, api, policy } = setup([delivery]);
  const v = await getOverview("2026-11-14", 1, "C1", deps);
  if (v.kind !== "overview") throw new Error();
  const action = {
    kind: "complete" as const,
    token: v.overview.actions[delivery.id]!.complete!,
  };
  policy.completionUserIds = [];
  expect(
    await handleMessengerAction(
      action,
      { groupId: "C1", userId: "book" },
      deps,
    ),
  ).toMatchObject({ kind: "text" });
  policy.completionUserIds = ["book"];
  await handleMessengerAction(action, { groupId: "C2", userId: "book" }, deps);
  policy.connection = { ...connection, baseId: "other" };
  await handleMessengerAction(action, { groupId: "C1", userId: "book" }, deps);
  expect(api.complete).not.toHaveBeenCalled();
});
it("quotes only the bound source task and notices missing quote tokens", async () => {
  const { deps, rows } = setup([delivery]);
  const v = await getOverview("2026-11-14", 1, "C1", deps);
  if (v.kind !== "overview") throw new Error();
  const action = {
    kind: "quote" as const,
    token: v.overview.actions[delivery.id]!.quote!,
  };
  expect(
    await handleMessengerAction(
      action,
      { groupId: "C1", userId: "staff" },
      deps,
    ),
  ).toMatchObject({ kind: "quote", quoteToken: "private-quote" });
  rows[0]!.quoteToken = null;
  expect(
    await handleMessengerAction(
      action,
      { groupId: "C1", userId: "staff" },
      deps,
    ),
  ).toMatchObject({ kind: "text", text: expect.stringContaining("A-2") });
});
it("does not consume the sole dispatch when authorization is revoked before writing", async () => {
  const { deps, api, policy } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  const action = {
    kind: "complete" as const,
    token: view.overview.actions[delivery.id]!.complete!,
  };
  let checks = 0;
  deps.currentPolicy = async () => ({
    ...policy,
    completionUserIds: ++checks === 2 ? [] : ["book"],
  });
  await handleMessengerAction(action, { groupId: "C1", userId: "book", eventId: "revoked" }, deps);
  expect(api.complete).not.toHaveBeenCalled();
  deps.currentPolicy = async () => policy;
  expect(await handleMessengerAction(
    action,
    { groupId: "C1", userId: "book", eventId: "authorized" },
    deps,
  )).toMatchObject({ kind: "overview", overview: { done: 1 } });
  expect(api.complete).toHaveBeenCalledTimes(1);
});
it("reports a confirmed save even when overview refresh fails", async () => {
  const { deps, api } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  api.listOverview.mockRejectedValue(new Error("offline"));
  expect(
    await handleMessengerAction(
      {
        kind: "complete",
        token: view.overview.actions[delivery.id]!.complete!,
      },
      { groupId: "C1", userId: "book" },
      deps,
    ),
  ).toMatchObject({
    kind: "text",
    text: expect.stringContaining("บันทึกสถานะเสร็จสิ้น"),
  });
});
it("recovers only by reading after a process interrupted between claim and dispatch response", async () => {
  const { deps, api } = setup();
  const { intent } = await deps.repo.claimRegistration({
    delivery: input,
    connection,
    day: "2026-11-14",
  });
  await deps.repo.beginDispatch(intent.id);
  await registerDelivery(command, source, deps);
  expect(api.create).not.toHaveBeenCalled();
});

it("rejects a provider duplicate outside the requested group instead of leaking its task", async () => {
  const { deps, api } = setup();
  api.findDuplicate.mockResolvedValue({
    ...delivery,
    sourceGroupId: "other",
    productId: "A-999",
  });
  await expect(registerDelivery(command, source, deps)).rejects.toThrow(
    "scope",
  );
  expect(api.create).not.toHaveBeenCalled();
});

it.each(["connection", "group", "disabled"])(
  "rechecks registration policy after profile lookup: %s",
  async (change) => {
    const { deps, api, policy } = setup();
    deps.profile = async () => {
      if (change === "connection")
        policy.connection = { ...connection, baseId: "different" };
      if (change === "group") policy.allowedGroupIds = [];
      if (change === "disabled")
        (policy as { connection: typeof connection | null }).connection = null;
      return { displayName: "เจ" };
    };
    await registerDelivery(command, source, deps);
    expect(api.create).not.toHaveBeenCalled();
    const { intent } = await deps.repo.claimRegistration({
      delivery: input,
      connection,
      day: "2026-11-14",
    });
    expect(intent.phase).toBe("prepared");
  },
);

it("keeps a confirmed completion successful when D1 observation bookkeeping fails", async () => {
  const { deps, api } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  deps.repo.recordObserved = async () => {
    throw new Error("D1 unavailable");
  };
  const result = await handleMessengerAction(
    { kind: "complete", token: view.overview.actions[delivery.id]!.complete! },
    { groupId: "C1", userId: "book" },
    deps,
  );
  expect(api.complete).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    kind: "overview",
    overview: { done: 1, items: [{ status: "Done" }] },
  });
});

it("recovers registration uncertainty before fallible duplicate and profile lookups", async () => {
  const { deps, api } = setup();
  const { intent } = await deps.repo.claimRegistration({
    delivery: input,
    connection,
    day: "2026-11-14",
  });
  await deps.repo.beginDispatch(intent.id);
  api.findDuplicate.mockRejectedValue(new Error("provider offline"));
  api.findBySourceEvent.mockRejectedValue(new Error("provider offline"));
  await expect(registerDelivery(command, source, deps)).resolves.toMatchObject({
    kind: "text",
    text: expect.stringContaining("ยังยืนยัน"),
  });
  expect(api.create).not.toHaveBeenCalled();
  expect(api.findDuplicate).not.toHaveBeenCalled();
});

it("preserves completion uncertainty when a re-entry reconciliation read fails", async () => {
  const { deps, api } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  const { intent } = await deps.repo.claimCompletion({
    deliveryId: delivery.id,
    recordId: delivery.recordId,
    groupId: "C1",
    connection,
    completion: { at: "2026-11-14T04:00:00Z", userId: "book", name: "Book" },
  });
  await deps.repo.beginDispatch(intent.id);
  api.get.mockRejectedValue(new Error("provider offline"));
  await expect(
    handleMessengerAction(
      {
        kind: "complete",
        token: view.overview.actions[delivery.id]!.complete!,
      },
      { groupId: "C1", userId: "book" },
      deps,
    ),
  ).resolves.toMatchObject({
    kind: "text",
    text: expect.stringContaining("ยังยืนยัน"),
  });
  expect(api.complete).not.toHaveBeenCalled();
});

it("does not let a failed profile lookup erase an existing completion write uncertainty", async () => {
  const { deps, api } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  const { intent } = await deps.repo.claimCompletion({
    deliveryId: delivery.id,
    recordId: delivery.recordId,
    groupId: "C1",
    connection,
    completion: { at: "2026-11-14T04:00:00Z", userId: "book", name: "Book" },
  });
  await deps.repo.beginDispatch(intent.id);
  deps.profile = async () => {
    throw new Error("profile offline");
  };
  await expect(
    handleMessengerAction(
      {
        kind: "complete",
        token: view.overview.actions[delivery.id]!.complete!,
      },
      { groupId: "C1", userId: "book" },
      deps,
    ),
  ).resolves.toMatchObject({
    kind: "text",
    text: expect.stringContaining("ยังยืนยัน"),
  });
  expect(api.complete).not.toHaveBeenCalled();
});

it("preserves uncertainty when a concurrent completion claim wins before the second read", async () => {
  const { deps, api } = setup([delivery]);
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error();
  const { intent } = await deps.repo.claimCompletion({
    deliveryId: delivery.id,
    recordId: delivery.recordId,
    groupId: "C1",
    connection,
    completion: { at: "2026-11-14T04:00:00Z", userId: "book", name: "Book" },
  });
  await deps.repo.beginDispatch(intent.id);
  // Simulate another request winning after this request's initial intent lookup.
  deps.repo.findCompletion = async () => null;
  api.get
    .mockResolvedValueOnce(delivery)
    .mockRejectedValueOnce(new Error("offline"));
  await expect(
    handleMessengerAction(
      {
        kind: "complete",
        token: view.overview.actions[delivery.id]!.complete!,
      },
      { groupId: "C1", userId: "book" },
      deps,
    ),
  ).resolves.toMatchObject({
    kind: "text",
    text: expect.stringContaining("ยังยืนยัน"),
  });
  expect(api.complete).not.toHaveBeenCalled();
});

it("still reports a different command as a duplicate when it recovers the original intent", async () => {
  const { deps, api } = setup();
  await registerDelivery(command, source, deps);
  const result = await registerDelivery(
    command,
    { ...source, eventId: "different-command" },
    deps,
  );
  expect(result).toMatchObject({
    kind: "text",
    text: expect.stringContaining("มีรายการจัดส่ง"),
  });
  expect(api.create).toHaveBeenCalledTimes(1);
});

it("refreshes today after completing a task from an older card", async () => {
  const { deps, api } = setup([delivery]);
  const v = await getOverview("2026-11-14", 1, "C1", deps);
  if (v.kind !== "overview") throw new Error();
  deps.clock.now = () => new Date("2026-11-15T01:00:00Z");
  api.listOverview.mockResolvedValue([]);
  await handleMessengerAction(
    { kind: "complete", token: v.overview.actions[delivery.id]!.complete! },
    { groupId: "C1", userId: "book" },
    deps,
  );
  expect(api.listOverview).toHaveBeenLastCalledWith(["C1"], "2026-11-15");
});

async function completionAction(deps: MessengerDeps) {
  const view = await getOverview("2026-11-14", 1, "C1", deps);
  if (view.kind !== "overview") throw new Error("Missing overview");
  return {
    kind: "complete" as const,
    token: view.overview.actions[delivery.id]!.complete!,
  };
}
const book = { groupId: "C1", userId: "book" };
it.each([false, true])(
  "completes a manually reopened delivery once, preserving history (clear metadata: %s)",
  async (clear) => {
    const { deps, rows, api } = setup([delivery]);
    const oldAction = await completionAction(deps);
    await handleMessengerAction(oldAction, book, deps);
    const first = (await deps.repo.findCompletion(
      connection,
      delivery.recordId,
    ))!;
    rows[0]!.status = "Pending";
    if (clear)
      Object.assign(rows[0]!, {
        completedAt: null,
        completedByUserId: null,
        completedByName: null,
      });
    expect(await handleMessengerAction(oldAction, book, deps)).toMatchObject({
      kind: "text",
      text: expect.stringContaining("/mess-overview"),
    });
    expect(api.complete).toHaveBeenCalledTimes(1);
    deps.clock.now = () => new Date("2026-11-14T05:00:00Z");
    const fresh = await completionAction(deps);
    await Promise.all([
      handleMessengerAction(fresh, book, deps),
      handleMessengerAction(fresh, book, deps),
    ]);
    expect(api.complete).toHaveBeenCalledTimes(2);
    expect(rows[0]).toMatchObject({
      status: "Done",
      completedAt: "2026-11-14T05:00:00.000Z",
    });
    const current = (await deps.repo.findCompletion(
      connection,
      delivery.recordId,
    ))!;
    expect(current.id).not.toBe(first.id);
    const history = await (env as unknown as { DB: D1Database }).DB.prepare(
      "SELECT phase,payload_json FROM messenger_write_intents WHERE id=?",
    )
      .bind(first.id)
      .first<{ phase: string; payload_json: string }>();
    expect(history?.phase).toBe("observed");
    expect(JSON.parse(history!.payload_json).completion).toEqual(
      first.completion,
    );
  },
);
it.each([false, true])(
  "does not confirm an uncertain save after manual Done (unrelated metadata: %s)",
  async (withMetadata) => {
    const { deps, rows, api } = setup([delivery]);
    const action = await completionAction(deps);
    api.complete.mockRejectedValue(new Error("timeout"));
    await handleMessengerAction(action, book, deps);
    rows[0]!.status = "Done";
    if (withMetadata)
      Object.assign(rows[0]!, {
        completedAt: "2026-11-14T04:00:00Z",
        completedByUserId: "other",
        completedByName: "Manual editor",
      });
    expect(await handleMessengerAction(action, book, deps)).toMatchObject({
      kind: "overview",
      overview: { done: 1 },
    });
    expect(
      (await deps.repo.findCompletion(connection, delivery.recordId))!.phase,
    ).toBe("dispatched");
    rows[0]!.status = "Pending";
    const fresh = await completionAction(deps);
    expect(await handleMessengerAction(fresh, book, deps)).toMatchObject({
      kind: "text",
      text: expect.stringContaining("ยังยืนยัน"),
    });
    expect(api.complete).toHaveBeenCalledTimes(1);
  },
);

it("shares today's Done/Pending and other dates' Pending in timeline order without cross-chat quote tokens", async () => {
  const mk = (id: string, day: string, sourceGroupId = "C2", status: Delivery["status"] = "Pending") => ({...delivery,id,recordId:id,productId:`A-${id.slice(1)}`,sourceGroupId,status,scheduledAt:`${day}T02:00:00Z`});
  const {deps,policy} = setup([mk("d9","2026-11-16"),mk("d8","2026-11-12"),mk("d3","2026-11-14","C2","Done"),mk("d2","2026-11-14","C1"),mk("d7","2026-11-13"),mk("d6","2026-11-15"),mk("d5","2026-11-13","C2","Done"),mk("d4","2026-11-14","removed")]);
  policy.allowedGroupIds.push("C2");
  const view = await getOverview("2026-11-14",1,"C1",deps);
  expect(view).toMatchObject({kind:"overview",overview:{total:6,todayTotal:2,done:1,items:[{id:"d2"},{id:"d3"},{id:"d7"},{id:"d8"},{id:"d6"}]}});
  if(view.kind!=="overview") throw Error();
  expect(view.overview.actions.d3!.quote).toBeNull();
  expect(view.overview.actions.d2!.quote).toBeTruthy();
  const stored = await deps.repo.getAction(view.overview.actions.d7!.complete!);
  expect(stored).toMatchObject({groupId:"C1",sourceGroupId:"C2",scheduledDay:"2026-11-13",day:"2026-11-14"});
});
it("uses one completion dispatch for distinct viewing-chat tokens and redelivery", async () => {
  const {deps,api,policy}=setup([delivery]); policy.allowedGroupIds.push("C2");
  const a=await getOverview("2026-11-14",1,"C1",deps), b=await getOverview("2026-11-14",1,"C2",deps);
  if(a.kind!=="overview"||b.kind!=="overview") throw Error();
  const action={kind:"complete" as const,token:b.overview.actions[delivery.id]!.complete!};
  await handleMessengerAction(action,{groupId:"C1",userId:"book"},deps);
  expect(api.complete).not.toHaveBeenCalled();
  await Promise.all([handleMessengerAction(action,{groupId:"C2",userId:"book"},deps),handleMessengerAction({kind:"complete",token:a.overview.actions[delivery.id]!.complete!},book,deps)]);
  await handleMessengerAction(action,{groupId:"C2",userId:"book"},deps);
  expect(api.complete).toHaveBeenCalledTimes(1);
  expect(b.overview.actions[delivery.id]!.quote).toBeNull();
});
it("blocks a forged cross-chat quote binding before delivering a quote token", async()=>{
  const {deps,policy}=setup([delivery]); policy.allowedGroupIds.push("C2");
  await deps.repo.putAction({token:"forged",kind:"quote",deliveryId:delivery.id,recordId:delivery.recordId,groupId:"C2",sourceGroupId:"C1",scheduledDay:"2026-11-14",day:"2026-11-14",page:1,connection});
  expect(await handleMessengerAction({kind:"quote",token:"forged"},{groupId:"C2",userId:"staff"},deps)).toMatchObject({kind:"text"});
});
it.each(["source", "viewer", "identity", "day"])("revalidates %s immediately before cross-group write",async change=>{
  const {deps,policy,api,rows}=setup([delivery]); policy.allowedGroupIds.push("C2");
  const view=await getOverview("2026-11-14",1,"C2",deps); if(view.kind!=="overview")throw Error();
  deps.profile=async()=>{
    if(change==="source") policy.allowedGroupIds=["C2"];
    if(change==="viewer") policy.allowedGroupIds=["C1"];
    if(change==="identity")rows[0]!.id="changed";
    if(change==="day")rows[0]!.scheduledAt="2026-11-15T02:00:00Z";
    return {displayName:"Book"};
  };
  await handleMessengerAction({kind:"complete",token:view.overview.actions[delivery.id]!.complete!},{groupId:"C2",userId:"book"},deps);
  expect(api.complete).not.toHaveBeenCalled();
});
it("clamps completion refresh when an older Pending row was the last row on page two",async()=>{
  const rows=Array.from({length:6},(_,i)=>({...delivery,id:`d${i}`,recordId:`r${i}`,productId:`A-${i+1}`,scheduledAt:"2026-11-13T02:00:00Z"}));
  const {deps,api}=setup(rows);
  const view=await getOverview("2026-11-14",2,"C1",deps);if(view.kind!=="overview")throw Error();
  const result=await handleMessengerAction({kind:"complete",token:view.overview.actions.d5!.complete!},book,deps);
  expect(result).toMatchObject({kind:"overview",overview:{page:1,total:5}});
  expect(api.complete).toHaveBeenCalledTimes(1);
});
it("keeps legacy same-chat bindings actionable",async()=>{
  const {deps,api}=setup([delivery]);
  await deps.repo.putAction({token:"legacy",kind:"complete",deliveryId:delivery.id,recordId:delivery.recordId,groupId:"C1",day:"2026-11-14",page:1,connection});
  await handleMessengerAction({kind:"complete",token:"legacy"},book,deps);
  expect(api.complete).toHaveBeenCalledTimes(1);
});

it("bounds group-name resolution to three visible groups and tolerates failures",async()=>{
  const {deps,policy}=setup(Array.from({length:6},(_,i)=>({...delivery,id:`d${i}`,recordId:`r${i}`,productId:`A-${i+1}`,sourceGroupId:`C${i+1}`})));
  policy.allowedGroupIds=Array.from({length:6},(_,i)=>`C${i+1}`);
  const lookup=vi.fn(async(g:string)=>{if(g==="C2")throw Error("unavailable");return `ทีม ${g}`;});deps.groupName=lookup;
  const result=await getOverview("2026-11-14",1,"C1",deps);
  expect(lookup.mock.calls.map(([g])=>g)).toEqual(["C1","C2","C3"]);
  expect(result).toMatchObject({kind:"overview",overview:{groupNames:{C1:"ทีม C1",C3:"ทีม C3"}}});
});
it("rejects out-of-scope provider responses before producing any action tokens",async()=>{
  const {deps,api}=setup();api.listOverview.mockResolvedValue([{...delivery,sourceGroupId:"removed"}]);
  await expect(getOverview("2026-11-14",1,"C1",deps)).rejects.toThrow("scope");
});
it("rejects missing pages for commands while empty overview stays on page one",async()=>{
  const {deps}=setup();
  expect(await getOverview("2026-11-14",2,"C1",deps)).toMatchObject({kind:"text"});
  expect(await getOverview("2026-11-14",1,"C1",deps)).toMatchObject({kind:"overview",overview:{total:0,items:[]}});
});
it("preserves write uncertainty across new tokens from another viewing chat",async()=>{
  const {deps,api,policy}=setup([delivery]);policy.allowedGroupIds.push("C2");
  const a=await getOverview("2026-11-14",1,"C1",deps);if(a.kind!=="overview")throw Error();
  api.complete.mockRejectedValue(new Error("ambiguous timeout"));
  await handleMessengerAction({kind:"complete",token:a.overview.actions[delivery.id]!.complete!},book,deps);
  const b=await getOverview("2026-11-14",1,"C2",deps);if(b.kind!=="overview")throw Error();
  expect(await handleMessengerAction({kind:"complete",token:b.overview.actions[delivery.id]!.complete!},{groupId:"C2",userId:"book"},deps)).toMatchObject({kind:"text",text:expect.stringContaining("ยังยืนยัน")});
  expect(api.complete).toHaveBeenCalledTimes(1);
});
