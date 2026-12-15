import { expect, it } from "vitest";
import {
  parseMessengerCommand,
  sanitizeMessengerEvent,
} from "../../src/messenger/parser";
import { parseSupportedLineEvents } from "../../src/line/types";
const ts = Date.parse("2026-11-13T16:59:00Z");
it.each([
  [
    "/mess\nพรุ่งนี้ 14:00 A-12977\n065 663 5369 (เจ)",
    "2026-11-14T07:00:00.000Z",
    "Scheduled",
  ],
  ["/mess แมสเลยค่า A-2", "2026-11-13T16:59:00.000Z", "Immediate"],
  ["/mess แมสตอนนี้ A-2", "2026-11-13T16:59:00.000Z", "Immediate"],
  ["/mess\nขอแมสตอนนี้ได้เลยนะคะ\nรหัส A-2", "2026-11-13T16:59:00.000Z", "Immediate"],
  ["/mess A-2\nแมสตอนนี้ค่าแมสปลายทางค่า", "2026-11-13T16:59:00.000Z", "Immediate"],
  ["/mess 09:00 A-10\nค่าแมสตอนนี้ 100 บาท", "2026-11-13T02:00:00.000Z", "Scheduled"],
  ["/mess วันนี้ 09:00 A-10", "2026-11-13T02:00:00.000Z", "Scheduled"],
])(
  "resolves schedule from original event: %s",
  (text, scheduledAt, scheduleType) => {
    expect(parseMessengerCommand(text, ts)).toMatchObject({
      ok: true,
      command: { type: "mess-register", scheduledAt, scheduleType },
    });
  },
);
it("resolves tomorrow across year boundary", () => {
  expect(
    parseMessengerCommand(
      "/mess พรุ่งนี้ 14:00 A-2",
      Date.parse("2026-12-31T16:59:00Z"),
    ),
  ).toMatchObject({ command: { scheduledAt: "2027-01-01T07:00:00.000Z" } });
});
it.each([
  "/mess A-1",
  "/mess วันนี้ A-1",
  "/mess วันนี้ 24:00 A-1",
  "/mess วันนี้ 14:60 A-1",
  "/mess แมสเลย A-1 A-2",
  "/mess แมสเลย วันนี้ 14:00 A-1",
  "/mess แมสเลย A-0",
  "/mess แมสเลย A-9007199254740992",
  "/mess-overview 31/2/2026",
  "/mess-overview 14/11/2026 0",
  "/mess-overview 14/11/2026 9007199254740992",
  "/mess พรุ่งนี้ 14:00 วันนี้ A-1",
])("rejects invalid/ambiguous input %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toEqual({
    ok: false,
    code: "invalid_messenger_command",
  });
});
it("does not default a missing event timestamp", () =>
  expect(parseMessengerCommand("/mess แมสเลย A-1", NaN)).toMatchObject({
    ok: false,
  }));
it.each([
  ["/mess-overview", "2026-11-13", 1],
  ["/mess-overview 2", "2026-11-13", 2],
  ["/book", "2026-11-13", 1],
  ["/book 2", "2026-11-13", 2],
  ["/tipwan", "2026-11-13", 1],
  ["/tipwan 2", "2026-11-13", 2],
])("parses overview %s", (text, day, page) =>
  expect(parseMessengerCommand(text, ts)).toEqual({
    ok: true,
    command: { type: "mess-overview", day, page },
  }),
);
it.each([
  "/mess\nแมสเลย A-1\n065 663 5369\nSTAY Hotel",
  "/mess\ninvalid\n065 663 5369\nSTAY Hotel",
])("removes pasted text before durable handoff %s", (text) => {
  const [event] = parseSupportedLineEvents({
    events: [
      {
        type: "message",
        timestamp: ts,
        webhookEventId: "e",
        replyToken: "r",
        source: { type: "group", groupId: "g", userId: "u" },
        message: { type: "text", id: "m", text, quoteToken: "private-token" },
      },
    ],
  });
  const safe = sanitizeMessengerEvent(event!);
  expect(JSON.stringify(safe)).not.toMatch(/065|STAY|invalid\\n/);
  expect(safe).toMatchObject({
    timestamp: ts,
    message: { id: "m", text: "/mess", quoteToken: "private-token" },
    messenger: { ok: expect.any(Boolean) },
  });
});
it("ignores other commands", () =>
  expect(parseMessengerCommand("/docs", ts)).toBeNull());

it.each(["/pickup A-100", "/pickup a100", "/pickup รหัสสินค้า 100", "/pickup\n❤️A-100❤️\nJ&T EMS", String.raw`/pickup A-100\nprivate address`])("parses pickup without a method alias: %s", text => {
  expect(parseMessengerCommand(text, ts)).toEqual({
    ok: true,
    command: { type: "delivery-register", productId: "A-100", methodId: "pickup" },
  });
});
it.each(["/pickup", "/pickup private address", "/pickup A-0", "/pickup A-1-2", "/pickup A-9007199254740992", "/pickup A-100 A-0", "/pickup A-100 A-9007199254740992"])("rejects missing or malformed pickup IDs: %s", text => {
  expect(parseMessengerCommand(text, ts)).toEqual({ ok: false, code: "invalid_pickup_command" });
});
it("keeps pickup timestamp errors typed", () => {
  expect(parseMessengerCommand("/pickup A-100", NaN)).toEqual({ ok: false, code: "invalid_pickup_command" });
});
it.each(["/pickup A-100 A-101", "/pickup A-100 A-100"])("distinguishes multiple valid pickup IDs: %s", text => {
  expect(parseMessengerCommand(text, ts)).toEqual({ ok: false, code: "multiple_pickup_product_ids" });
});
it.each(["/pickup2 A-100", "/pickup-now A-100", "/pickups A-100"])("ignores similar pickup prefixes: %s", text => {
  expect(parseMessengerCommand(text, ts)).toBeNull();
});
it.each([
  ["/pickup A-100", { ok: true, command: { type: "delivery-register", productId: "A-100", methodId: "pickup" } }],
  ["/pickup A-0", { ok: false, code: "invalid_pickup_command" }],
  ["/pickup A-100 A-101", { ok: false, code: "multiple_pickup_product_ids" }],
])("preserves pickup input through sanitization: %s", (text, messenger) => {
  const [event] = parseSupportedLineEvents({ events: [{
    type: "message", timestamp: ts, webhookEventId: "pickup-event", replyToken: "r",
    source: { type: "group", groupId: "g", userId: "u" },
    message: { type: "text", id: "m", text: `${text}\nprivate address 0812345678` },
  }] });
  const safe = sanitizeMessengerEvent(event!);
  expect(safe).toMatchObject({ message: { text: "/pickup" }, messenger });
  expect(JSON.stringify(safe)).not.toContain("private address");
  expect(sanitizeMessengerEvent(safe)).toEqual(safe);
});
it("preserves the delivery command shape", () => {
  expect(parseMessengerCommand("/delivery J&T A-100", ts)).toEqual({
    ok: true, command: { type: "delivery-register", productId: "A-100" },
  });
});

it.each([
  ["/mess 14:30 A-12977", "2026-11-13T16:59:00Z", "2026-11-13T07:30:00.000Z"],
  [
    "/mess\n14:30 A-12977\n065 663 5369\nSTAY Hotel",
    "2026-11-13T17:01:00Z",
    "2026-11-14T07:30:00.000Z",
  ],
])(
  "defaults a bare time to the original event Bangkok day: %s",
  (text, received, scheduledAt) => {
    expect(parseMessengerCommand(text, Date.parse(received))).toEqual({
      ok: true,
      command: {
        type: "mess-register",
        productId: "A-12977",
        scheduledAt,
        scheduleType: "Scheduled",
      },
    });
  },
);
it.each([
  "/mess 24:00 A-1",
  "/mess 14:60 A-1",
  "/mess 14:30 15:00 A-1",
  "/mess 14:30 พรุ่งนี้ 14:00 A-1",
])("rejects invalid or ambiguous bare times: %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toMatchObject({ ok: false });
});

it.each([
  "/mess-overview tomorrow",
  "/book tomorrow",
  "/book 0",
  "/tipwan 0",
  "/mess-overview 14/11/2026",
  "/mess-overview 14/11/2026 2",
  "/mess-overview 0",
  "/mess-overview 9007199254740992",
])("does not allow selecting another overview day: %s", (text) =>
  expect(parseMessengerCommand(text, ts)).toMatchObject({ ok: false }),
);

it.each([
  [
    "/mess\nรหัส A-12676\n🛵 แมส 14.30 ค่าแมสปลายทาง\nชื่อผู้รับ\n080 2892464\nบ้านเลขที่ 165/27",
    "2026-11-13T16:59:00Z",
    "2026-11-13T07:30:00.000Z",
  ],
  [
    "/mess\nรหัส A-12676\n🛵 แมส 14:30 ค่าแมสปลายทาง",
    "2026-11-13T17:01:00Z",
    "2026-11-14T07:30:00.000Z",
  ],
  ["/mess 14.30 A-12676", "2026-11-13T16:59:00Z", "2026-11-13T07:30:00.000Z"],
  [
    "/mess\nรหัส A-12676\n🛵 พรุ่งนี้ 14.30",
    "2026-11-13T16:59:00Z",
    "2026-11-14T07:30:00.000Z",
  ],
])("accepts staff courier time format: %s", (text, received, scheduledAt) => {
  expect(parseMessengerCommand(text, Date.parse(received))).toEqual({
    ok: true,
    command: {
      type: "mess-register",
      productId: "A-12676",
      scheduledAt,
      scheduleType: "Scheduled",
    },
  });
});
it.each([
  "/mess A-1\nแมส 24.00",
  "/mess A-1\nแมส 14.60",
  "/mess A-1\nแมส 14.30 15:00",
  "/mess A-1\nแมส 14.30\nพรุ่งนี้ 15:00",
  "/mess 14.30 พรุ่งนี้ 15:00 A-1",
  "/mess A-1\nโทร 080 2892464",
])("rejects invalid or conflicting staff courier times: %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toMatchObject({ ok: false });
});
it("keeps explicit day and time on separate lines supported", () => {
  expect(parseMessengerCommand("/mess พรุ่งนี้\n14:30 A-1", ts)).toMatchObject({
    ok: true,
    command: { scheduledAt: "2026-11-14T07:30:00.000Z" },
  });
});

it.each([
  "/mess\nแมสออก 14:30 ค่า\nA-12676\nส่ง ผู้รับ\nHotel\nสุขุมวิทซอย 24\nเบอร์ 0615044426",
  "/mess A-12676\nนัดแมส 14.30",
  "/mess A-12676\nappointment 14:30",
  "/mess A-12676\n14:30 ส่งปลายทาง",
])("defaults varied wording to today: %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toMatchObject({
    ok: true,
    command: {
      productId: "A-12676",
      scheduledAt: "2026-11-13T07:30:00.000Z",
      scheduleType: "Scheduled",
    },
  });
});
it.each([
  "/mess พรุ่งนี้ แมสเลย A-1",
  "/mess แมสเลย พรุ่งนี้ A-1",
  "/mess แมสเลย 14:30 A-1",
  "/mess แมสตอนนี้หรือพรุ่งนี้ 14:30 A-1",
  "/mess แมสตอนนี้ 14.30 A-1",
  "/mess แมสตอนนี้ แมสเลย A-1",
  "/mess A-1\nค่า แมสตอนนี้ 100 บาท",
  "/mess A-1\nแมสออก 14:30\nอีกเวลา 15.30",
  "/mess A-1\nออก 24:00",
  "/mess A-1\nเบอร์ 061.50.44.426\nบ้านเลขที่ 165/27",
])("rejects conflicting or missing schedules in varied wording: %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toMatchObject({ ok: false });
});

it.each(["/booking", "/book-now", "/book2", "/tipwan2", "/tipwan-now"])("ignores similar prefixes: %s", text => {
  expect(parseMessengerCommand(text, ts)).toBeNull();
});

it.each([
  "/mess แมส 14.30 a-12676",
  "/mess แมส 14.30 A12676",
  "/mess แมส 14.30 a12676",
  "/mess แมส 14.30 รหัส 12676",
  "/mess แมส 14.30 รหัสสินค้า 12676",
  "/mess แมส 14.30 รหัสสินค้า a12676",
  "/mess\n❤️ แมส 14.30 ❤️\n❤️รหัสสินค้า a-12676❤️",
  "/mess ❤️a12676❤️ 14:30",
  "/mess\n" + String.raw`แมส 14.30\nรหัสสินค้า a12676`,
])("accepts soldout-style product ID formats and normalizes to A-<n>: %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toMatchObject({
    ok: true,
    command: {
      type: "mess-register",
      productId: "A-12676",
      scheduledAt: "2026-11-13T07:30:00.000Z",
      scheduleType: "Scheduled",
    },
  });
});

it.each([
  "/mess แมสเลย a-0",
  "/mess แมสเลย A01234",
  "/mess แมสเลย A 1234",
  "/mess แมสเลย A-1-2",
  "/mess แมสเลย รหัส 0",
  "/mess แมสเลย ❤️รหัสสินค้า A-1❤️4❤️",
  "/mess แมสเลย a1234 A-5678",
  "/mess แมสเลย A-1 รหัส 2",
  "/mess แมสเลย a-9007199254740992",
])("rejects malformed or multiple soldout-style product IDs: %s", (text) => {
  expect(parseMessengerCommand(text, ts)).toEqual({
    ok: false,
    code: "invalid_messenger_command",
  });
});

it.each([
  ["/Mess แมสเลย A-1234  ", { ok: true, command: { type: "mess-register", productId: "A-1234", scheduledAt: "2026-11-13T16:59:00.000Z", scheduleType: "Immediate" } }],
  ["/DELIVERY A-1234 ", { ok: true, command: { type: "delivery-register", productId: "A-1234" } }],
  ["/Pickup A-1234  ", { ok: true, command: { type: "delivery-register", productId: "A-1234", methodId: "pickup" } }],
  ["/Mess-Overview 2  ", { ok: true, command: { type: "mess-overview", day: "2026-11-13", page: 2 } }],
  ["/Book  ", { ok: true, command: { type: "mess-overview", day: "2026-11-13", page: 1 } }],
  ["/Tipwan 2 ", { ok: true, command: { type: "mess-overview", day: "2026-11-13", page: 2 } }],
])("parses mixed-case messenger command %s", (text, expected) => {
  expect(parseMessengerCommand(text, ts)).toEqual(expected);
});

it.each(["/Booking", "/Book-now", "/Book2", "/Tipwan2", "/Tipwan-now", "/Pickup2 A-100"])(
  "ignores mixed-case similar prefixes: %s",
  (text) => {
    expect(parseMessengerCommand(text, ts)).toBeNull();
  },
);

it("sanitizes mixed-case messenger commands to lowercase command name", () => {
  const [event] = parseSupportedLineEvents({
    events: [
      {
        type: "message",
        timestamp: ts,
        webhookEventId: "e-mixed",
        replyToken: "r",
        source: { type: "group", groupId: "g", userId: "u" },
        message: { type: "text", id: "m", text: "/Mess\nแมสเลย A-1\n065 663 5369" },
      },
    ],
  });
  const safe = sanitizeMessengerEvent(event!);
  expect(safe).toMatchObject({
    message: { id: "m", text: "/mess" },
    messenger: { ok: true, command: { type: "mess-register", productId: "A-1" } },
  });
  expect(JSON.stringify(safe)).not.toContain("065 663 5369");
});
