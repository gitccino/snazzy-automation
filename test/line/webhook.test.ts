import { fakeMutationCoordinator } from "../helpers/mutation";
import { expect, it, vi } from "vitest";
import type { AuditLog } from "../../src/db/audit";
import type { LineRepository } from "../../src/db/line-repository";
import type { InventoryClient } from "../../src/line/airtable-inventory";
import type { LineClient } from "../../src/line/client";
import { processLineEvents, type WebhookDeps } from "../../src/line/webhook";
import type { SupportedLineEvent } from "../../src/line/types";

const event: SupportedLineEvent = {
  type: "message",
  webhookEventId: "evt-1",
  replyToken: "reply-1",
  source: { type: "group", groupId: "C1", userId: "U1" },
  message: { type: "text", id: "msg-1", text: "/help" },
};

function deps(): WebhookDeps {
  const repo = {
    claimEvent: vi.fn().mockResolvedValue(true),
    releaseEvent: vi.fn().mockResolvedValue(undefined),
    findEventReply: vi.fn().mockResolvedValue(null),
    saveEventReply: vi.fn().mockResolvedValue(undefined),
    findPendingBySourceEvent: vi.fn(),
    createPending: vi.fn(),
    claimPending: vi.fn(),
    isDuplicateSoldoutApproval: vi.fn().mockResolvedValue(false),
    setPendingAfter: vi.fn(),
    resetPending: vi.fn(),
    resolvePending: vi.fn(),
    finalizeAction: vi.fn(),
    latestReversible: vi.fn(),
  } satisfies LineRepository;
  const line = { sendReplyMessages: vi.fn().mockResolvedValue({requestId:null}),
    pushMessage: vi.fn(),
    replyFlex: vi.fn().mockResolvedValue(undefined),
    replyQuotedText: async () => undefined, replyText: vi.fn().mockResolvedValue(undefined),
    replyButtons: vi.fn().mockResolvedValue(undefined),
    getGroupMemberProfile: vi.fn().mockResolvedValue({ userId: "U1", displayName: "Mint" }),
  } satisfies LineClient;
  const inventory = {
    listSalesForDay: vi.fn().mockResolvedValue([]),
    findByProductId: vi.fn(),
    updateSaleValues: vi.fn(),
  } satisfies InventoryClient;
  const audit = { record: vi.fn().mockResolvedValue(undefined) } satisfies AuditLog;
  return {
    mutation: fakeMutationCoordinator(inventory),
    publicBaseUrl: "https://worker.example",
    allowedGroupId: "C1",
    confirmationEnabled: true,
    clock: { now: () => new Date("2026-09-01T10:00:00.000Z") },
    ids: { next: () => "corr-1" },
    repo,
    audit,
    inventory,
    line,
    triggerUpload: vi.fn(),
    triggerDocs: vi.fn(),
  };
}

it("claims, ignores, and audits a disallowed group once", async () => {
  const d = deps();
  const disallowed: SupportedLineEvent = { ...event, source: { ...event.source, groupId: "OTHER" } };

  await processLineEvents([disallowed], d);

  expect(d.repo.claimEvent).toHaveBeenCalledWith("evt-1", "OTHER");
  expect(d.line.sendReplyMessages).not.toHaveBeenCalled();
  expect(d.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "line_disallowed_group" }));
});

it("deduplicates help before replying", async () => {
  const d = deps();
  vi.mocked(d.repo.claimEvent).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

  await processLineEvents([event, event], d);

  expect(d.line.getGroupMemberProfile).not.toHaveBeenCalled();
  expect(d.line.sendReplyMessages).toHaveBeenCalledTimes(1);
});

it("releases the event claim when command processing throws", async () => {
  const d = deps();
  vi.mocked(d.line.getGroupMemberProfile).mockRejectedValueOnce(new Error("LINE unavailable"));

  const sale = { ...event, message: { ...event.message, text: "/soldout A-1 ราคา 100" } };
  await expect(processLineEvents([sale], d)).rejects.toThrow("LINE unavailable");

  expect(d.repo.releaseEvent).toHaveBeenCalledWith("evt-1");
});

it.each([
  ["/help", "คำสั่งที่ใช้ได้"],
  ["/search A-1", "A-1"],
])("delivers %s while the LINE profile API is unavailable", async (command, expected) => {
  const d = deps();
  vi.mocked(d.line.getGroupMemberProfile).mockRejectedValue(new Error("LINE profile unavailable"));
  vi.mocked(d.inventory.findByProductId).mockResolvedValue({
    recordId: "rec1", productId: "A-1", uploadDate: null, airtableUrl: "https://airtable/r",
    inventoryStatus: "In", soldPrice: null, soldAt: null, soldBy: null,
  });

  await processLineEvents([{ ...event, message: { ...event.message, text: command } }], d);

  expect(d.line.sendReplyMessages).toHaveBeenCalledWith("reply-1", [
    expect.objectContaining({ type: "flex", altText: expect.stringContaining(expected) }),
  ]);
  expect(d.line.getGroupMemberProfile).not.toHaveBeenCalled();
});

it("passes source and applying webhook IDs into soldout lifecycle", async () => {
  const d = deps();
  const soldoutEvent: SupportedLineEvent = {
    ...event,
    message: { ...event.message, text: "/soldout A-1 ราคา 100" },
  };
  vi.mocked(d.inventory.findByProductId).mockResolvedValue({
    recordId: "rec1", productId: "A-1", uploadDate: null, airtableUrl: "https://airtable/r",
    inventoryStatus: "In", soldPrice: null, soldAt: null, soldBy: null,
  });
  vi.mocked(d.repo.findPendingBySourceEvent).mockResolvedValue(null);
  vi.mocked(d.repo.createPending).mockImplementation(async (value) => value);

  await processLineEvents([soldoutEvent], d);

  expect(d.repo.createPending).toHaveBeenCalledWith(expect.objectContaining({ sourceEventId: "evt-1" }));
});

it("uses the signed source user ID when LINE profile identity disagrees", async () => {
  const d = deps();
  const soldoutEvent: SupportedLineEvent = {
    ...event,
    message: { ...event.message, text: "/soldout A-1 ราคา 100" },
  };
  vi.mocked(d.line.getGroupMemberProfile).mockResolvedValue({
    userId: "U-profile-mismatch",
    displayName: "Mint",
  });
  vi.mocked(d.inventory.findByProductId).mockResolvedValue({
    recordId: "rec1", productId: "A-1", uploadDate: null, airtableUrl: "https://airtable/r",
    inventoryStatus: "In", soldPrice: null, soldAt: null, soldBy: null,
  });
  vi.mocked(d.repo.findPendingBySourceEvent).mockResolvedValue(null);
  vi.mocked(d.repo.createPending).mockImplementation(async (value) => value);

  await processLineEvents([soldoutEvent], d);

  expect(d.repo.createPending).toHaveBeenCalledWith(expect.objectContaining({
    requesterUserId: "U1",
  }));
});

it.each([
  ["duplicate action", "action=soldout&action=revert&decision=approve&token=tok"],
  ["duplicate decision", "action=soldout&decision=approve&decision=reject&token=tok"],
  ["duplicate token", "action=soldout&decision=approve&token=tok&token=other"],
  ["missing action", "decision=approve&token=tok"],
  ["missing decision", "action=soldout&token=tok"],
  ["missing token", "action=soldout&decision=approve"],
  ["empty action", "action=&decision=approve&token=tok"],
  ["empty decision", "action=soldout&decision=&token=tok"],
  ["empty token", "action=soldout&decision=approve&token="],
  ["unexpected key", "action=soldout&decision=approve&token=tok&extra=value"],
])("rejects postback with %s without consuming a token", async (_name, data) => {
  const d = deps();
  const postback: SupportedLineEvent = {
    type: "postback",
    webhookEventId: "evt-postback",
    replyToken: "reply-postback",
    source: { type: "group", groupId: "C1", userId: "U1" },
    postback: { data },
  };
  vi.mocked(d.repo.claimPending).mockResolvedValue(null);

  await processLineEvents([postback], d);

  expect(d.repo.claimPending).not.toHaveBeenCalled();
  expect(d.repo.resolvePending).not.toHaveBeenCalled();
  expect(d.line.sendReplyMessages).toHaveBeenCalledWith("reply-postback", [{type:"text",text:"คำยืนยันไม่ถูกต้อง"}]);
});

it("delivers report Flex replies without inventory mutation or pipeline execution", async () => {
  const d = deps();
  await processLineEvents([{ ...event, message: { ...event.message, text: "/report" } }], d);
  expect(d.line.sendReplyMessages).toHaveBeenCalledWith("reply-1", [expect.objectContaining({type:"flex",altText:expect.stringContaining("สรุปยอดขาย"),contents:expect.objectContaining({type:"bubble"})})]);
  expect(d.inventory.updateSaleValues).not.toHaveBeenCalled();
  expect(d.triggerUpload).not.toHaveBeenCalled(); expect(d.triggerDocs).not.toHaveBeenCalled();
});

it('retains a recovery conflict warning in the long confirmation reply', async()=>{
  const {sendCommandReply}=await import('../../src/line/webhook');
  const d=deps();
  const text='x'.repeat(2001);
  const warning='⚠️ ตรวจสอบข้อมูลสินค้า';
  await sendCommandReply('reply',{kind:'buttons',text,approveData:'approve',rejectData:'reject',recoveryWarning:warning},d.line,'https://example.com');
  expect(d.line.sendReplyMessages).toHaveBeenCalledWith('reply', [expect.objectContaining({type:'text',text:warning+'\n'+text}), expect.objectContaining({type:'template'})]);
});

it.each(["สวัสดีครับ", "hello", "/unknown", "/soldout-extra A-1 thb 100", "   "])(
  "silently ignores unrecognized message %j",
  async (text) => {
    const d = deps();

    await processLineEvents([{ ...event, message: { ...event.message, text } }], d);

    expect(d.repo.saveEventReply).not.toHaveBeenCalled();
    expect(d.line.replyText).not.toHaveBeenCalled();
    expect(d.line.sendReplyMessages).not.toHaveBeenCalled();
    expect(d.line.replyButtons).not.toHaveBeenCalled();
    expect(d.inventory.findByProductId).not.toHaveBeenCalled();
  },
);

it("still replies with validation errors for recognized commands", async () => {
  const d = deps();

  await processLineEvents([{ ...event, message: { ...event.message, text: "/search" } }], d);

  expect(d.line.sendReplyMessages).toHaveBeenCalledWith("reply-1", [expect.objectContaining({type:"text",text:expect.stringContaining("ไม่พบรหัสสินค้า")})]);
  expect(d.repo.saveEventReply).toHaveBeenCalledTimes(1);
});

it('routes disabled messenger commands to explicit guidance instead of ignoring them',async()=>{
 const {prepareLineReply}=await import('../../src/line/webhook');
 const {sanitizeMessengerEvent}=await import('../../src/messenger/parser');
 const input=sanitizeMessengerEvent({...event,timestamp:Date.parse('2026-11-14T01:00:00Z'),message:{type:'text',id:'m',text:'/mess แมสเลย A-2'}} as SupportedLineEvent);
 expect(await prepareLineReply(input,deps())).toMatchObject({kind:'text',text:expect.stringContaining('ตั้งค่า')});
});
it('never falls back to a second send after a quote send fails',async()=>{
 const {sendCommandReply}=await import('../../src/line/webhook'); const d=deps();
 vi.mocked(d.line.sendReplyMessages).mockRejectedValueOnce(new Error('unknown acceptance'));
 await expect(sendCommandReply('reply',{kind:'quoted-text',text:'รายการจัดส่ง A-2',quoteToken:'private'},d.line,d.publicBaseUrl)).rejects.toThrow('unknown acceptance');
 expect(d.line.sendReplyMessages).toHaveBeenCalledTimes(1); expect(d.line.replyText).not.toHaveBeenCalled();
});
it('does not replay a saved messenger reply without current preparation',async()=>{
 const d=deps();vi.mocked(d.repo.findEventReply).mockResolvedValue({kind:'text',text:'stale success'});
 const {sanitizeMessengerEvent}=await import('../../src/messenger/parser');
 const safe=sanitizeMessengerEvent({...event,timestamp:Date.parse('2026-11-14T01:00:00Z'),message:{type:'text',id:'m',text:'/mess แมสเลย A-2'}} as SupportedLineEvent);
 await processLineEvents([safe],d);expect(d.line.replyText).not.toHaveBeenCalledWith('reply-1','stale success');
});
