import { expect, it } from "vitest";
import { createAuditLog } from "../../src/db/audit";
import { createLineMutationRepository } from "../../src/db/line-mutation-repository";
import { createLineRepository } from "../../src/db/line-repository";
import { createInventoryClient } from "../../src/line/airtable-inventory";
import { createLineClient } from "../../src/line/client";
import { createMutationCoordinator } from "../../src/line/mutation-recovery";
import { renderCommandReply } from "../../src/line/reply-renderer";
import { prepareLineReply } from "../../src/line/webhook";
import type { SupportedLineEvent } from "../../src/line/types";
import { testEnv } from "../helpers/env";
import { fakeFetch, fixedClock, sequentialIdGenerator } from "../helpers/fakes";

let nextFixture = 122;

function setup(
  initialStatus: string | null = "In",
  productMeta: { imageUrl?: string | null; brandName?: string | null } = {},
) {
  const productId = `A-${++nextFixture}`;
  let status = initialStatus;
  const writes: unknown[] = [];
  let loseResponse = false;
  let rejectWrite = false;
  const db = testEnv().DB;
  const clock = fixedClock("2026-12-08T10:00:00.000Z");
  const ids = sequentialIdGenerator(productId);
  const repo = createLineRepository(db, ids, clock);
  const inventory = createInventoryClient({
    baseId: "app1",
    tableId: "tbl1",
    token: "test-token",
    fieldMap: { "Inventory Status": "สถานะ" },
    fetch: fakeFetch([
      {
        match: request => request.method === "GET",
        respond: () => Response.json({ records: status === null ? [] : [{
          id: "rec1",
          fields: {
            "Product ID": productId,
            "สถานะ": status,
            "Sold Price": 900,
            ...(productMeta.imageUrl ? { "Product Images": [{ url: productMeta.imageUrl }] } : {}),
            ...(productMeta.brandName ? { "Brand Name": productMeta.brandName } : {}),
          },
        }] }),
      },
      {
        match: request => request.method === "PATCH",
        respond: async request => {
          const body = await request.json<{ fields: Record<string, string> }>();
          writes.push(body);
          if (rejectWrite) {
            rejectWrite = false;
            return Response.json({}, { status: 422 });
          }
          status = body.fields["สถานะ"]!;
          if (loseResponse) throw new Error("Airtable response lost");
          return Response.json({});
        },
      },
    ]),
  });
  const group = { type: "group", groupId: "C1", userId: "U1" } as const;
  async function send(event: SupportedLineEvent) {
    event = { ...event, webhookEventId: `${productId}-${event.webhookEventId}` };
    return prepareLineReply(event, {
      audit: createAuditLog(db, ids, clock),
      clock,
      confirmationEnabled: false,
      ids,
      inventory,
      line: createLineClient({
        channelAccessToken: "test-token",
        fetch: async () => Response.json({ userId: event.source.userId, displayName: "Mint" }),
      }),
      mutation: createMutationCoordinator(event.webhookEventId, {
        repo, inventory, ids,
        mutationRepo: createLineMutationRepository(db, clock),
        status: async () => "terminal",
        registerFollowup: async () => {},
      }),
      publicBaseUrl: "https://worker.example",
      repo,
      triggerDocs: async () => { throw new Error("Unexpected docs command"); },
      triggerUpload: async () => { throw new Error("Unexpected upload command"); },
    });
  }
  return {
    writes,
    productId,
    status: () => status,
    setStatus: (value: string) => { status = value; },
    loseNextResponse: () => { loseResponse = true; },
    rejectNextWrite: () => { rejectWrite = true; },
    request: (command = "reserve", id = "request") => send({
      type: "message", webhookEventId: id, replyToken: id, source: group,
      message: { id, type: "text", text: `/${command} ${productId}` },
    }),
    click: (data: string, id = "confirm", userId = group.userId as string) => send({
      type: "postback", webhookEventId: id, replyToken: id,
      source: { ...group, userId }, postback: { data },
    }),
  };
}

async function confirmation(result: ReturnType<typeof prepareLineReply>) {
  const reply = await result;
  expect(reply?.kind).toBe("buttons");
  if (reply?.kind !== "buttons") throw new Error("Expected LINE confirmation");
  return reply;
}

it.each([
  ["reserve", "Reserve"],
  ["trade", "Trade"],
  ["rent", "Rent"],
])("applies /%s and returns the product with a fresh confirmation for each change", async (command, target) => {
  const fixture = setup();
  const reserve = await confirmation(fixture.request(command));
  expect(reserve.text).toContain(`${fixture.productId} จาก In เป็น ${target}`);
  expect(renderCommandReply(reserve, "https://worker.example")).toMatchObject([
    { type: "flex", altText: expect.stringContaining(target) },
  ]);
  expect(fixture.writes).toEqual([]);
  expect(await fixture.click(reserve.approveData)).toMatchObject({ kind: "text", text: expect.stringContaining(target) });
  await fixture.click(reserve.approveData);
  await fixture.click(reserve.approveData, "second-tap");
  expect(fixture.writes).toEqual([{ fields: { "สถานะ": target } }]);
  const release = await confirmation(fixture.request(command, "request-again"));
  await fixture.click(release.approveData, "confirm-again");
  expect(fixture.writes).toEqual([{ fields: { "สถานะ": target } }, { fields: { "สถานะ": "In" } }]);
});

it.each(["reserve", "trade", "rent"])("keeps the record unchanged when /%s is canceled or the approval becomes stale", async command => {
  const fixture = setup();
  const canceled = await confirmation(fixture.request(command));
  await fixture.click(canceled.rejectData, "cancel");
  await fixture.click(canceled.approveData, "canceled-approval");
  const stale = await confirmation(fixture.request(command, "request-again"));
  fixture.setStatus("Out");
  await fixture.click(stale.approveData, "stale-approval");
  expect(fixture.writes).toEqual([]);
  expect(fixture.status()).toBe("Out");
});

it("does not treat another staff member's tap as the requester's confirmation", async () => {
  const fixture = setup();
  const reply = await confirmation(fixture.request());
  await fixture.click(reply.approveData, "other-user", "U2");
  expect(fixture.writes).toEqual([]);
  await fixture.click(reply.approveData);
  expect(fixture.status()).toBe("Reserve");
});

it("reconciles a lost Airtable response without patching the record twice", async () => {
  const fixture = setup();
  const reply = await confirmation(fixture.request());
  fixture.loseNextResponse();
  expect(await fixture.click(reply.approveData)).toMatchObject({ kind: "text", text: expect.stringContaining("Reserve") });
  expect(await fixture.click(reply.approveData)).toMatchObject({ kind: "text", text: expect.stringContaining("Reserve") });
  expect(fixture.writes).toHaveLength(1);
});

it.each([
  ["reserve", "Out"],
  ["trade", "Rent"],
  ["rent", "Trade"],
  ["rent", null],
])("rejects /%s when the product status is %s", async (command, initialStatus) => {
  const fixture = setup(initialStatus);
  expect(await fixture.request(command)).toMatchObject({ kind: "text" });
  expect(fixture.writes).toEqual([]);
  expect(fixture.status()).toBe(initialStatus);
});

it("rejects an approval after someone else already set the proposed status", async () => {
  const fixture = setup();
  const reply = await confirmation(fixture.request());
  fixture.setStatus("Reserve");
  expect(await fixture.click(reply.approveData)).toMatchObject({ kind: "text", text: expect.stringContaining("เปลี่ยนแล้ว") });
  expect(fixture.writes).toEqual([]);
});

it("applies one PATCH when two confirmation events arrive together", async () => {
  const fixture = setup();
  const reply = await confirmation(fixture.request("trade"));
  await Promise.all([
    fixture.click(reply.approveData, "first-tap"),
    fixture.click(reply.approveData, "second-tap"),
  ]);
  expect(fixture.writes).toEqual([{ fields: { "สถานะ": "Trade" } }]);
});

it("does not issue a second PATCH when the same approval overlaps its retry", async () => {
  const fixture = setup();
  const reply = await confirmation(fixture.request("rent"));
  await Promise.allSettled([
    fixture.click(reply.approveData),
    fixture.click(reply.approveData),
  ]);
  expect(fixture.writes).toEqual([{ fields: { "สถานะ": "Rent" } }]);
  expect(await fixture.click(reply.approveData)).toMatchObject({ kind: "text", text: expect.stringContaining("Rent") });
});

it("allows a fresh tap when Airtable definitively rejected the previous write", async () => {
  const fixture = setup();
  const reply = await confirmation(fixture.request());
  fixture.rejectNextWrite();
  await expect(fixture.click(reply.approveData)).rejects.toMatchObject({ code: "airtable_inventory_update_failed" });
  expect(fixture.status()).toBe("In");
  expect(await fixture.click(reply.approveData, "fresh-tap")).toMatchObject({ kind: "text", text: expect.stringContaining("Reserve") });
  expect(fixture.status()).toBe("Reserve");
});

it.each([
  ["trade", "Trade"],
  ["rent", "Rent"],
  ["reserve", "Reserve"],
])("renders photo, brand, product ID, and status transition on /%s confirmation cards in both directions", async (command, target) => {
  const imageUrl = "https://cdn.example/products/a-100.jpg";
  const fixture = setup("In", { imageUrl, brandName: "Chanel" });

  const forward = await confirmation(fixture.request(command));
  const [forwardMsg] = renderCommandReply(forward, "https://worker.example");
  expect(forwardMsg).toMatchObject({
    type: "flex",
    contents: {
      type: "bubble",
      hero: { type: "image", url: imageUrl, size: "full", aspectRatio: "4:3", aspectMode: "cover" },
      body: {
        contents: [
          {
            contents: [
              expect.anything(),
              {
                contents: [
                  { text: `/${command}` },
                  { text: "ยืนยันการเปลี่ยนสถานะ" },
                ],
              },
            ],
          },
          {
            contents: [
              { contents: [{ text: "รหัสสินค้า" }, { text: fixture.productId }] },
              { contents: [{ text: "แบรนด์" }, { text: "Chanel" }] },
              { contents: [{ text: "สถานะ" }, { text: `In → ${target}` }] },
            ],
          },
        ],
      },
    },
  });

  // Retrying the same event while pending keeps the photo and brand on the card.
  const retry = await confirmation(fixture.request(command));
  expect(retry.statusChange).toEqual({
    command,
    productId: fixture.productId,
    fromStatus: "In",
    toStatus: target,
    imageUrl,
    brandName: "Chanel",
  });

  await fixture.click(forward.approveData);
  expect(fixture.status()).toBe(target);

  const reverse = await confirmation(fixture.request(command, "request-back"));
  const [reverseMsg] = renderCommandReply(reverse, "https://worker.example");
  expect(reverseMsg).toMatchObject({
    type: "flex",
    contents: {
      hero: { type: "image", url: imageUrl },
      body: {
        contents: [
          expect.anything(),
          {
            contents: [
              { contents: [{ text: "รหัสสินค้า" }, { text: fixture.productId }] },
              { contents: [{ text: "แบรนด์" }, { text: "Chanel" }] },
              { contents: [{ text: "สถานะ" }, { text: `${target} → In` }] },
            ],
          },
        ],
      },
    },
  });

  await fixture.click(reverse.approveData, "confirm-back");
  expect(fixture.status()).toBe("In");
});

it.each([
  ["trade", "Trade"],
  ["rent", "Rent"],
  ["reserve", "Reserve"],
])("omits photo and brand gracefully on /%s confirmation cards when product metadata is missing", async (command, target) => {
  const fixture = setup("In");
  const reply = await confirmation(fixture.request(command));
  const [message] = renderCommandReply(reply, "https://worker.example");
  expect(message).toMatchObject({
    type: "flex",
    contents: {
      type: "bubble",
      body: {
        contents: [
          {
            contents: [
              expect.anything(),
              {
                contents: [
                  { text: `/${command}` },
                  { text: "ยืนยันการเปลี่ยนสถานะ" },
                ],
              },
            ],
          },
          {
            contents: [
              { contents: [{ text: "รหัสสินค้า" }, { text: fixture.productId }] },
              { contents: [{ text: "สถานะ" }, { text: `In → ${target}` }] },
            ],
          },
        ],
      },
    },
  });
  if (message?.type !== "flex") throw new Error("Expected flex message");
  expect(message.contents).not.toHaveProperty("hero");
});
