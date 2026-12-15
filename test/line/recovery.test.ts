import { fakeMutationCoordinator } from "../helpers/mutation";
import { expect, it, vi } from "vitest";
import { createLineRepository } from "../../src/db/line-repository";
import { createInventoryClient, type InventoryClient } from "../../src/line/airtable-inventory";
import { prepareSoldout, resolveSoldout } from "../../src/line/soldout";
import { prepareRevert, resolveRevert } from "../../src/line/revert";
import { processLineEvents, type WebhookDeps } from "../../src/line/webhook";
import type { InventoryProduct, SaleValues, SupportedLineEvent } from "../../src/line/types";
import { testEnv } from "../helpers/env";
import { sequentialIdGenerator } from "../helpers/fakes";

let sequence = 99000;
function setup(productOverrides: Partial<Pick<InventoryProduct, "imageUrl"> & SaleValues> = {}) {
  const productId = `A-${sequence++}`;
  const ids = sequentialIdGenerator(productId);
  let now = new Date("2026-09-01T10:00:00.000Z");
  const clock = { now: () => now };
  const actor = { groupId: `C-${productId}`, userId: "U1", displayName: "Mint" };
  let state: InventoryProduct = {
    recordId: `rec-${productId}`, productId, uploadDate: null, airtableUrl: "https://airtable/r",
    inventoryStatus: "In", soldPrice: null, soldAt: null, soldBy: null, ...productOverrides,
  };
  const writes: SaleValues[] = [];
  const inventory = {
    listSalesForDay: vi.fn().mockResolvedValue([]),
    findByProductId: vi.fn(async () => ({ ...state })),
    updateSaleValues: vi.fn(async (_recordId: string, values: SaleValues) => {
      writes.push(values);
      state = { ...state, ...values };
    }),
  } satisfies InventoryClient;
  const d = { repo: createLineRepository(testEnv().DB, ids, clock), inventory, ids, clock, mutation: fakeMutationCoordinator(inventory) };
  const source = (name: string) => `${productId}-${name}`;
  return { d, actor, productId, source, writes, state: () => state, setTime: (iso: string) => { now = new Date(iso); } };
}

it("serializes concurrent soldout preparations and approvals by product across groups", async () => {
  const h = setup();
  const replies = await Promise.all([
    prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("one"), true, h.d),
    prepareSoldout({ productId: h.productId, soldPrice: 200 }, { ...h.actor, groupId: "other-group" }, h.source("two"), true, h.d),
  ]);
  expect(replies.filter(reply => reply.kind === "buttons")).toHaveLength(1);
  const pending = await Promise.all([h.d.repo.findPendingBySourceEvent(h.source("one")), h.d.repo.findPendingBySourceEvent(h.source("two"))]);
  const owner = pending.find(p => p !== null)!;
  await Promise.all([
    resolveSoldout("approve", owner.token, { ...h.actor, groupId: owner.groupId }, h.source("apply-one"), "corr-one", h.d),
    resolveSoldout("approve", owner.token, { ...h.actor, groupId: owner.groupId }, h.source("apply-two"), "corr-two", h.d),
  ]);
  expect(h.writes).toHaveLength(1);
  expect((await testEnv().DB.prepare("SELECT count(*) AS n FROM line_actions WHERE product_id = ?").bind(h.productId).first<{ n: number }>())?.n).toBe(1);
});

it("replaces elapsed pending soldout commands but retains uncertain applying ownership", async () => {
  const h = setup();
  await prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("one"), true, h.d);
  h.setTime("2026-09-01T10:11:00.000Z");
  expect((await prepareSoldout({ productId: h.productId, soldPrice: 200 }, h.actor, h.source("two"), true, h.d)).kind).toBe("buttons");
  expect((await h.d.repo.findPendingBySourceEvent(h.source("one")))?.status).toBe("expired");
  const pending = (await h.d.repo.findPendingBySourceEvent(h.source("two")))!;
  h.d.inventory.updateSaleValues.mockRejectedValueOnce(new Error("write uncertain"));
  await expect(resolveSoldout("approve", pending.token, h.actor, h.source("apply"), "corr", h.d)).rejects.toThrow("write uncertain");
  h.setTime("2026-09-01T11:00:00.000Z");
  expect((await prepareSoldout({ productId: h.productId, soldPrice: 300 }, h.actor, h.source("three"), true, h.d)).kind).toBe("text");
  expect((await h.d.repo.findPendingBySourceEvent(h.source("two")))?.status).toBe("applying");
  await resolveSoldout("approve", pending.token, h.actor, h.source("apply"), "corr", h.d);
  expect(h.state().soldPrice).toBe(200);
});

it("does not mistake a stale prepare matching another completed sale for its own recovered write", async () => {
  const h = setup();
  const staleProduct = { ...h.state() };
  await prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("first"), false, h.d);
  h.d.inventory.findByProductId.mockResolvedValueOnce(staleProduct);
  await prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("late"), false, h.d);
  expect(h.writes).toHaveLength(1);
  expect((await testEnv().DB.prepare("SELECT count(*) AS n FROM line_actions WHERE product_id = ?").bind(h.productId).first<{ n: number }>())?.n).toBe(1);
  expect((await h.d.repo.findPendingBySourceEvent(h.source("late")))?.status).toBe("rejected");
});

it("replaces an unclicked revert after eleven minutes without expiring applying reverts", async () => {
  const h = setup();
  await prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("sale"), false, h.d);
  await prepareRevert(h.actor, h.source("revert-one"), h.d);
  h.setTime("2026-09-01T10:11:00.000Z");
  expect((await prepareRevert(h.actor, h.source("revert-two"), h.d)).kind).toBe("buttons");
  expect((await h.d.repo.findPendingBySourceEvent(h.source("revert-one")))?.status).toBe("expired");
  const pending = (await h.d.repo.findPendingBySourceEvent(h.source("revert-two")))!;
  await h.d.repo.claimPending(pending.token, h.actor.groupId, "revert", h.source("apply"), h.d.clock.now().toISOString());
  h.setTime("2026-09-01T11:00:00.000Z");
  expect((await prepareRevert(h.actor, h.source("revert-three"), h.d)).kind).toBe("text");
  expect((await h.d.repo.findPendingBySourceEvent(h.source("revert-two")))?.status).toBe("applying");
});

it("retains revert ownership through uncertain write, recovery read failure, and expiry", async () => {
  const h = setup();
  await prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("sale"), false, h.d);
  await prepareRevert(h.actor, h.source("revert"), h.d);
  const pending = (await h.d.repo.findPendingBySourceEvent(h.source("revert")))!;
  const realWrite = h.d.inventory.updateSaleValues.getMockImplementation()!;
  h.d.inventory.updateSaleValues.mockImplementationOnce(async (...args) => { await realWrite(...args); throw new Error("response lost"); });
  const retry = () => resolveRevert("approve", pending.token, h.actor, h.source("apply"), "corr", h.d);
  await expect(retry()).rejects.toThrow("response lost");
  h.d.inventory.findByProductId.mockRejectedValueOnce(new Error("read unavailable"));
  await expect(retry()).rejects.toThrow("read unavailable");
  expect((await h.d.repo.findPendingBySourceEvent(h.source("revert")))?.status).toBe("applying");
  h.setTime("2026-09-01T11:00:00.000Z");
  expect(await h.d.repo.claimPending(pending.token, h.actor.groupId, "revert", "intruder", h.d.clock.now().toISOString())).toBeNull();
  expect((await retry()).text).toContain("สำเร็จ");
  expect(h.writes).toHaveLength(2);
  expect(await h.d.repo.latestReversible(h.actor.groupId)).toBeNull();
});

it("restores exact legacy In values through the real Airtable writer and D1 audit", async () => {
  const legacy: SaleValues = { inventoryStatus: "In", soldPrice: 800, soldAt: "2026-08-01", soldBy: "Previous operator" };
  const h = setup(legacy);
  let fields: Record<string, unknown> = { "Product ID": h.productId, "Inventory Status": "In", "Sold Price": 800, "Sold At": "2026-08-01", "Sold By": "Previous operator" };
  const inventory = createInventoryClient({ baseId: "app", tableId: "tbl", token: "test", fetch: async (_url, init) => {
    if (init?.method === "PATCH") {
      fields = { ...fields, ...JSON.parse(String(init.body)).fields };
      return Response.json({});
    }
    return Response.json({ records: [{ id: "rec1", fields }] });
  } });
  const d = { ...h.d, inventory, mutation: fakeMutationCoordinator(inventory) };
  await prepareSoldout({ productId: h.productId, soldPrice: 100 }, h.actor, h.source("sale"), false, d);
  await prepareRevert(h.actor, h.source("revert"), d);
  const pending = (await d.repo.findPendingBySourceEvent(h.source("revert")))!;
  await resolveRevert("approve", pending.token, h.actor, h.source("apply"), h.source("corr"), d);
  expect(await inventory.findByProductId(h.productId)).toMatchObject(legacy);
  const audit = await testEnv().DB.prepare("SELECT after_value FROM audit_events WHERE correlation_id = ?").bind(h.source("corr")).first<{ after_value: string }>();
  expect(JSON.parse(audit!.after_value)).toEqual(legacy);
});

function webhookSetup(productOverrides?: Parameters<typeof setup>[0]) {
  const h = setup(productOverrides);
  const line = { sendReplyMessages: vi.fn().mockResolvedValue({requestId:null}), replyFlex: vi.fn(), pushMessage: vi.fn(), replyQuotedText: async () => undefined, replyText: vi.fn().mockResolvedValue(undefined), replyButtons: vi.fn(), getGroupMemberProfile: vi.fn().mockResolvedValue({ userId: "U1", displayName: "Mint" }) };
  const d: WebhookDeps = { ...h.d, publicBaseUrl: "https://worker.example", line, allowedGroupId: h.actor.groupId, confirmationEnabled: false, audit: { record: vi.fn() }, triggerDocs: vi.fn(), triggerUpload: vi.fn() };
  const message = (name: string, text: string): SupportedLineEvent => ({ type: "message", webhookEventId: h.source(name), replyToken: `reply-${name}`, source: { type: "group", groupId: h.actor.groupId, userId: h.actor.userId }, message: { id: name, type: "text", text } });
  return { ...h, d, message, line, inventory: h.d.inventory };
}

it.each(["ready", "busy"] as const)("replies once when distinct soldout approval taps race with recovery %s", async status => {
  const h = webhookSetup();
  h.d.confirmationEnabled = true;
  await processLineEvents([h.message("sale", `/soldout ${h.productId} THB 100`)], h.d);
  const pending = (await h.d.repo.findPendingBySourceEvent(h.source("sale")))!;
  h.line.sendReplyMessages.mockClear();

  const tap = (name: string, timestamp = h.d.clock.now().getTime()) => processLineEvents([{
    type: "postback", source: h.message(name, "").source,
    webhookEventId: h.source(name), replyToken: `reply-${name}`,
    timestamp,
    postback: { data: `action=soldout&decision=approve&token=${pending.token}` },
  }], h.d);
  let markWriting!: () => void;
  const writing = new Promise<void>(resolve => { markWriting = resolve; });
  let releaseWrite!: () => void;
  const release = new Promise<void>(resolve => { releaseWrite = resolve; });
  const write = h.inventory.updateSaleValues.getMockImplementation()!;
  h.inventory.updateSaleValues.mockImplementationOnce(async (...args) => {
    markWriting();
    await release;
    await write(...args);
  });
  const first = tap("first");
  await writing;
  const recoverToken = vi.spyOn(h.d.mutation, "recoverToken").mockResolvedValueOnce({ status });
  try {
    await tap("concurrent");
  } finally {
    recoverToken.mockRestore();
    releaseWrite();
    await first;
  }
  await tap("immediate");
  const timestamp = h.d.clock.now().getTime() + 500;
  h.setTime("2026-09-01T10:00:02.000Z");
  await tap("processed-late", timestamp);
  await tap("first");

  expect(h.writes).toHaveLength(1);
  expect(h.line.sendReplyMessages.mock.calls).toEqual([
    ["reply-first", [{ type: "text", text: `บันทึกรายการขาย ${h.productId} เรียบร้อยแล้ว` }]],
  ]);
  await tap("late");
  expect(h.line.sendReplyMessages).toHaveBeenLastCalledWith("reply-late", [
    { type: "text", text: "⚠️ คำยืนยันหมดอายุหรือถูกใช้แล้ว" },
  ]);
  expect(h.writes).toHaveLength(1);
});

it("scopes sale approval deduplication to the confirmation and its group", async () => {
  const first = setup();
  const second = setup();
  const actor = first.actor;
  const firstConfirmation = await prepareSoldout(
    { productId: first.productId, soldPrice: 100 }, actor, first.source("sale"), true, first.d,
  );
  const secondConfirmation = await prepareSoldout(
    { productId: second.productId, soldPrice: 200 }, actor, second.source("sale"), true, second.d,
  );
  if (firstConfirmation.kind !== "buttons" || secondConfirmation.kind !== "buttons")
    throw new Error("missing_sale_confirmation");

  const firstToken = new URLSearchParams(firstConfirmation.approveData).get("token")!;
  const secondToken = new URLSearchParams(secondConfirmation.approveData).get("token")!;
  await resolveSoldout("approve", firstToken, actor, first.source("approve"), "corr-first", first.d);
  expect(await resolveSoldout("approve", firstToken, second.actor, second.source("foreign"), "corr-foreign", first.d))
    .toEqual({ kind: "text", text: "⚠️ คำยืนยันหมดอายุหรือถูกใช้แล้ว" });
  expect(await resolveSoldout("approve", secondToken, actor, second.source("approve"), "corr-second", second.d))
    .toMatchObject({ kind: "text", text: expect.stringContaining(second.productId) });
  expect(first.writes).toHaveLength(1);
  expect(second.writes).toHaveLength(1);
});

it.each([
  { inventoryStatus: "Trade", imageUrl: "https://images.example/product.jpg" },
  { inventoryStatus: "In", imageUrl: "https://images.example/product.jpg" },
  { inventoryStatus: "Reserve", imageUrl: null },
])("confirms and records a $inventoryStatus sale through LINE", async product => {
  const h = webhookSetup(product);
  h.d.confirmationEnabled = true;

  await processLineEvents([h.message("sale", `/soldout ${h.productId} THB 100`)], h.d);

  const pending = await h.d.repo.findPendingBySourceEvent(h.source("sale"));
  expect(pending?.before.inventoryStatus).toBe(product.inventoryStatus);
  const [confirmation] = h.line.sendReplyMessages.mock.lastCall?.[1] ?? [];
  expect(confirmation).toMatchObject({ type: "flex", altText: expect.stringContaining(h.productId) });
  if (product.imageUrl) expect(confirmation).toHaveProperty("contents.hero.url", product.imageUrl);
  else expect(confirmation).not.toHaveProperty("contents.hero");
  expect(JSON.stringify(confirmation)).toContain("100 บาท");
  expect(JSON.stringify(confirmation)).toContain(`action=soldout&decision=reject&token=${pending!.token}`);
  expect(h.writes).toHaveLength(0);
  await processLineEvents([{
    type: "postback", source: { type: "group", groupId: h.actor.groupId, userId: h.actor.userId },
    webhookEventId: h.source("approve"), replyToken: "reply-approve",
    postback: { data: `action=soldout&decision=approve&token=${pending!.token}` },
  }], h.d);

  expect(h.state()).toMatchObject({ inventoryStatus: "Out", soldPrice: 100 });
  expect(h.line.sendReplyMessages.mock.lastCall?.[1]).toEqual([
    { type: "text", text: `บันทึกรายการขาย ${h.productId} เรียบร้อยแล้ว` },
  ]);
});

it("attempts later events despite reply failure without replaying an uncertain mutation reply", async () => {
  const h = webhookSetup();
  const events = [h.message("sale", `/soldout ${h.productId} THB 100`), h.message("help", "/help")];
  h.line.sendReplyMessages.mockRejectedValueOnce(new Error("reply response lost"));
  await expect(processLineEvents(events, h.d)).rejects.toThrow("reply response lost");
  expect(h.line.sendReplyMessages.mock.calls.map(call => call[0])).toEqual(["reply-sale", "reply-help"]);
  expect(h.line.replyText).not.toHaveBeenCalled();
  const saleReply = h.line.sendReplyMessages.mock.calls[0];
  await processLineEvents(events, h.d);
  expect(h.line.sendReplyMessages.mock.calls.map(call => call[0])).toEqual(["reply-sale", "reply-help"]);
  expect(h.line.replyText).not.toHaveBeenCalled();
  expect(saleReply?.[1]).toEqual(expect.any(Array));
  expect(h.writes).toHaveLength(1);
  expect(h.state().soldBy).toBe("Mint (U1)");
});

it("does not starve a later event on repeated invalid reply-token redeliveries", async () => {
  const h = webhookSetup();
  h.line.sendReplyMessages.mockImplementation(async token => { if (token === "reply-one") throw new Error("invalid reply token"); });
  const events = [h.message("one", "/help"), h.message("two", "/help")];
  await expect(processLineEvents(events, h.d)).rejects.toThrow("invalid reply token");
  await expect(processLineEvents(events, h.d)).resolves.toBeUndefined();
  expect(h.line.sendReplyMessages.mock.calls.map(call => call[0])).toEqual(["reply-one", "reply-two"]);
});

it.each(["soldout", "revert"] as const)("recovers completed %s when saving the delivery outcome failed", async kind => {
  const h = webhookSetup();
  let event = h.message("sale", `/soldout ${h.productId} THB 100`);
  if (kind === "revert") {
    await processLineEvents([event], h.d);
    await prepareRevert(h.actor, h.source("revert"), h.d);
    const pending = (await h.d.repo.findPendingBySourceEvent(h.source("revert")))!;
    event = {
      type: "postback", source: { ...event.source, userId: "U2" }, webhookEventId: h.source("approve"),
      replyToken: "reply-revert", postback: { data: `action=revert&decision=approve&token=${pending.token}` },
    };
    h.line.getGroupMemberProfile.mockResolvedValue({ userId: "U2", displayName: "Fern" });
  }
  const save = h.d.repo.saveEventReply.bind(h.d.repo);
  h.d.repo.saveEventReply = vi.fn().mockRejectedValueOnce(new Error("outcome unavailable")).mockImplementation(save);
  await expect(processLineEvents([event], h.d)).rejects.toThrow("outcome unavailable");
  h.setTime("2026-09-01T11:00:00.000Z");
  await processLineEvents([event], h.d);
  const delivered = h.line.sendReplyMessages.mock.lastCall;
  if (kind === "soldout") {
    expect(delivered?.[1]).toEqual([{ type: "text", text: `บันทึกรายการขาย ${h.productId} เรียบร้อยแล้ว` }]);
  } else {
    expect(delivered?.[1]?.[0]?.altText).toContain("สำเร็จ");
  }
  expect(h.writes).toHaveLength(kind === "soldout" ? 1 : 2);
  const action = await testEnv().DB.prepare("SELECT actor FROM line_actions WHERE product_id = ? AND kind = ?")
    .bind(h.productId, kind).first<{ actor: string }>();
  expect(action?.actor).toBe(kind === "soldout" ? "Mint (U1)" : "Fern (U2)");
});

it("releases a claimed event when correlation ID generation fails", async () => {
  const h = webhookSetup();
  const event = h.message("one", "/help");
  h.d.ids = { next: () => { throw new Error("ID generator failed"); } };
  await expect(processLineEvents([event], h.d)).rejects.toThrow("ID generator failed");
  expect(await h.d.repo.claimEvent(event.webhookEventId, h.actor.groupId)).toBe(true);
});
