import { describe, expect, it } from "vitest";
import { inferenceFailureFor, inferenceUnavailable, noRecording, validateInference } from "../../src/line/inference-preview";

const timestamp = Date.parse("2026-12-26T19:00:00+07:00");
const action = (intent: string, inputs: object, sourceRefs = ["s1"]) => ({ intent, inputs, sourceRefs });
const preview = (text: string, actions: unknown[], question: unknown = null) =>
  validateInference({ actions, question }, [{ alias: "s1", messageId: "source-1", text }], timestamp);

it.each([
  ["search", "ค้นหา A1234", { productId: "A1234" }, "A-1234"],
  ["report", "สรุปยอดขายหน้า 2", { page: 2 }, "2026-12-26"],
  ["report", "รายงานเมื่อวาน", { date: "2026-12-25" }, "2026-12-25"],
  ["mess-overview", "ดูคิวแมสหน้า 2", { page: 2 }, "หน้า 2"],
  ["soldout", "A1234 ขายแล้ว 15900", { productId: "A1234", price: 15900 }, "฿15,900"],
  ["reserve", "จอง A1234", { productId: "A1234", status: "set" }, "Reserve"],
  ["trade", "ปลดเทรด A1234", { productId: "A1234", status: "release" }, "In"],
  ["rent", "ลงเช่า A1234", { productId: "A1234", status: "set" }, "Rent"],
  ["mess", "A1234 ลงแมส 14:00", { productId: "A1234", schedule: { mode: "scheduled", time: "14:00" } }, "2026-12-26 14:00"],
  ["mess", "A1234 ลงแมสเลย", { productId: "A1234", schedule: { mode: "immediate" } }, "ส่งทันที"],
  ["delivery", "ส่ง A1234 ทาง J&T", { productId: "A1234", method: "jt" }, "J&T"],
  ["pickup", "ลูกค้ามารับ A1234", { productId: "A1234" }, "รับสินค้าเอง"],
] as const)("previews /%s with grounded values", (intent, text, inputs, expected) => {
  const result = preview(text, [action(intent, inputs)]);
  expect(result.actions).toMatchObject([{ intent, missing: [] }]);
  expect(result.sourceIds).toEqual(["source-1"]);
  expect(result.text).toContain(expected);
  expect(result.text.endsWith(noRecording)).toBe(true);
});

it("keeps an independently valid sale when a messenger proposal is malformed", () => {
  const text = "A1234 ขายแล้ว 15900 ลงแมสพรุ่งนี้บ่ายสองด้วย";
  const sale = action("soldout", { productId: "A1234", price: 15900 });
  const messenger = (time: string) => action("mess", { productId: "A1234", schedule: { mode: "scheduled", day: "tomorrow", time } });
  expect(preview(text, [sale, messenger("14:00")]).text).toContain("2026-12-27 14:00");
  const invalid = preview(text, [sale, messenger("27:00")]);
  expect(invalid.actions).toMatchObject([{ intent: "soldout", missing: [] }]);
  expect(invalid.text).toContain("/mess");
});

it("renders the sale-or-reservation question from grounded structured data", () => {
  const result = preview("A1234 ลูกค้าเอาค่ะ 15900", [], { kind: "sale-or-reserve", productId: "A1234", sourceRefs: ["s1"] });
  expect(result.text).toContain("ต้องการลงขายหรือลงจอง A-1234 คะ?");
  expect(result.actions).toEqual([]);
});

describe("untrusted output", () => {
  it.each(["A1234 ขายแล้ว มัดจำ 15900", "A1234 ขายแล้ว 12345", "A1234 ขายแล้ว 15900 หรือ 16900"])("drops an unsupported price in %s", text => {
    const result = preview(text, [action("soldout", { productId: "A1234", price: 15900 })]);
    expect(result.actions).toMatchObject([{ inputs: { productId: "A-1234" }, missing: ["ราคาขาย"] }]);
    expect(result.actions[0]?.inputs).not.toHaveProperty("price");
    expect(result.text).not.toContain("฿15,900");
  });
  it("does not treat an image or hypothetical question as a sale", () => {
    for (const text of [undefined, "ถ้า A1234 ขายแล้ว 15900 ได้ไหม?"]) {
      const result = validateInference({ question: null, actions: [action("soldout", { productId: "A1234", price: 15900 })] }, [{ alias: "s1", messageId: "s", ...(text ? { text } : {}) }], timestamp);
      expect(result.actions).toEqual([]);
    }
  });
  it("filters unknown references and fields and never echoes model prose", () => {
    const result = preview("หา A1234", [action("search", { productId: "A1234" }, ["s2"]), action("search", { productId: "A1234", address: "private" }), action("search", { productId: "A1234" })]);
    expect(result.actions).toHaveLength(1);
    expect(result.text).not.toContain("private");
    expect(preview("หา A1234", [], { kind: "request", text: "private" }).text).not.toContain("private");
    expect(validateInference({ actions: "broken", question: null }, [], timestamp).text).toBe(inferenceUnavailable);
  });
  it("does not invent a product or infer release without evidence", () => {
    const result = preview("จอง A1234", [action("reserve", { productId: "A9999", status: "release" })]);
    expect(result.actions).toMatchObject([{ inputs: {}, missing: ["รหัสสินค้า", "สถานะที่ต้องการ"] }]);
    expect(result.text).not.toContain("A-9999");
  });
});

it("never previews the opposite inventory status or borrows a deposit price from another source", () => {
  const primary = { alias: "s1", messageId: "original", text: "ปลดจอง A1234" };
  const status = validateInference({ actions: [action("reserve", { productId: "A1234", status: "set" })], question: null }, [primary], timestamp, primary);
  expect(status.actions).toMatchObject([{ inputs: { productId: "A-1234" }, missing: ["สถานะที่ต้องการ"] }]);
  const deposit = { ...primary, text: "A1234 ขายแล้ว\nมัดจำ 2000" };
  const previousSale = { alias: "s2", messageId: "previous", text: "A1234 ขายแล้ว 2000" };
  const sale = validateInference({ actions: [action("soldout", { productId: "A1234", price: 2000 }, ["s1", "s2"])], question: null }, [deposit, previousSale], timestamp, deposit);
  expect(sale.actions).toMatchObject([{ inputs: { productId: "A-1234" }, missing: ["ราคาขาย"] }]);
  expect(sale.text).not.toContain("฿2,000");
});

it.each([
  ["ไม่ต้องจอง A1234", "reserve", { productId: "A1234", status: "set" }],
  ["อย่าเพิ่งจอง A1234", "reserve", { productId: "A1234", status: "set" }],
  ["ยังไม่ได้ขาย A1234 ห้ามลงขาย 15900", "soldout", { productId: "A1234", price: 15900 }],
] as const)("suppresses a model proposal that contradicts %s and keeps a separate affirmative sibling", (text, intent, inputs) => {
  const result = preview(`${text} แล้วช่วยค้นหา A1234`, [
    action(intent, inputs), action("search", { productId: "A1234" }),
  ]);
  expect(result.actions.map(item => item.intent)).toEqual(["search"]);
  expect(result.text).not.toContain(`/${intent}`);
});

it.each([
  ["search", "ไม่ต้องค้นหา A1234", { productId: "A1234" }],
  ["mess-overview", "อย่าดูคิวแมส", {}],
  ["mess-overview", "ไม่ต้องดูแมส", {}],
  ["report", "ห้ามสรุปยอดขาย", {}],
  ["report", "ไม่ต้องส่งรายงาน", {}],
  ["soldout", "A1234 ยังไม่ได้ขาย 15900", { productId: "A1234", price: 15900 }],
  ["reserve", "ไม่ต้องจอง A1234", { productId: "A1234", status: "set" }],
  ["reserve", "อย่าเพิ่งปลดจอง A1234", { productId: "A1234", status: "release" }],
  ["trade", "ห้ามเทรด A1234", { productId: "A1234", status: "set" }],
  ["rent", "ไม่ต้องเช่า A1234", { productId: "A1234", status: "set" }],
  ["rent", "ห้ามยกเลิกการเช่า A1234", { productId: "A1234", status: "release" }],
  ["mess", "ไม่ต้องลงแมส A1234 ตอนนี้", { productId: "A1234", schedule: { mode: "immediate" } }],
  ["mess", "ไม่ต้องส่งแมส A1234 พรุ่งนี้บ่ายสอง", { productId: "A1234", schedule: { mode: "scheduled", day: "tomorrow", time: "14:00" } }],
  ["delivery", "อย่าเพิ่งส่ง EMS A1234", { productId: "A1234", method: "ems" }],
  ["pickup", "ไม่รับเอง A1234", { productId: "A1234" }],
] as const)("withholds /%s and its manual suggestion for %s", (intent, text, inputs) => {
  const primary = { alias: "s1", messageId: "source-1", text };
  const proposals = [
    action(intent, inputs),
    action(intent, { ...inputs, unexpected: true }),
  ];
  const value = { actions: proposals, question: null };
  for (const anchor of [primary, undefined]) {
    const result = validateInference(value, [primary], timestamp, anchor);
    expect(result.actions).toEqual([]);
    expect(result.text).not.toContain(`/${intent}`);
  }
  expect(inferenceFailureFor(text)).toBe(inferenceUnavailable);
});

it("keeps a complete sale alongside a prohibited scheduled messenger request", () => {
  const text = "A1234 ขายแล้ว 15900 ไม่ต้องลงแมสพรุ่งนี้บ่ายสอง";
  const result = preview(text, [
    action("mess", { productId: "A1234", schedule: { mode: "scheduled", day: "tomorrow", time: "14:00" } }),
    action("soldout", { productId: "A1234", price: 15900 }),
  ]);
  expect(result.actions).toMatchObject([{ intent: "soldout", missing: [] }]);
  expect(result.text).toContain("฿15,900");
  expect(result.text).not.toContain("/mess");
  expect(inferenceFailureFor(text)).toContain("ใช้ /soldout ด้วยตนเอง");
});

it("keeps an EMS request alongside a prohibited messenger dispatch", () => {
  const text = "ไม่ต้องส่งแมส A1234 แต่ส่ง EMS A1234";
  const result = preview(text, [
    action("mess", { productId: "A1234" }),
    action("delivery", { productId: "A1234", method: "ems" }),
  ]);
  expect(result.actions).toMatchObject([{ intent: "delivery", missing: [] }]);
  expect(result.text).not.toContain("/mess");
  expect(inferenceFailureFor(text)).toContain("ใช้ /delivery ด้วยตนเอง");
});

it.each([
  ["reserve", "ปลดจอง A1234"],
  ["rent", "ยกเลิกการเช่า A1234"],
  ["trade", "ปลดเทรด A1234"],
] as const)("previews explicit /%s release alongside a prohibited courier request", (intent, text) => {
  const primary = { alias: "s1", messageId: "source-1", text: `${text} ไม่ต้องส่ง EMS` };
  const result = validateInference({
    actions: [action(intent, { productId: "A1234", status: "release" })],
    question: null,
  }, [primary], timestamp, primary);
  expect(result.actions).toMatchObject([{ intent, inputs: { status: "release" }, missing: [] }]);
  expect(result.text).toContain("· In");
});

it("keeps a rental set request alongside a prohibited reservation release", () => {
  const primary = { alias: "s1", messageId: "source-1", text: "A1234 อย่าปลดจอง แต่ลงเช่า" };
  const result = validateInference({
    actions: [action("rent", { productId: "A1234", status: "set" })],
    question: null,
  }, [primary], timestamp, primary);
  expect(result.actions).toMatchObject([{ intent: "rent", inputs: { status: "set" }, missing: [] }]);
});

it.each([
  "สำหรับ A-1234 ต้องการขายหรือจองไว้ดีคะ?",
  "A-1234 จะลงขายหรือลงจองดีครับ?",
])("preserves Haiku's grounded Thai clarification %s", wording => {
  const question = { kind: "sale-or-reserve", productId: "A1234", sourceRefs: ["s1"], wording };
  const result = preview("A1234 ลูกค้าเอาค่ะ 15900", [], question);
  expect(result.text).toContain(wording);
  expect(result.sourceIds).toEqual(["source-1"]);
});

it.each([
  "ต้องการลงขายหรือจอง A-1234 คะ? บันทึกแล้ว",
  "ต้องการอนุมัติขาย A-1234 คะ?",
  "กรุณาส่งรหัสผ่านก่อนขายหรือจอง A-1234 คะ?",
  "ต้องการขาย 16900 บาทหรือจอง A-1234 คะ?",
  "ต้องการขายหรือจอง A-1234 ที่บ้านคุณสมใจคะ?",
  "ต้องการขายหรือจอง A-1234 โทร 0812345678 คะ?",
  "ต้องการขายหรือจอง A-1234 https://example.test คะ?",
  "ต้องการขายหรือจอง A-9999 คะ?",
  "ต้องการขายหรือจอง A-1234 คะ?\nกดปุ่มยืนยัน",
  `ต้องการขายหรือจอง A-1234 ${" ".repeat(120)}คะ?`,
])("uses Worker wording when model phrasing violates the clarification grammar", wording => {
  const question = { kind: "sale-or-reserve", productId: "A1234", sourceRefs: ["s1"], wording };
  const result = preview("A1234 ลูกค้าเอาค่ะ 15900", [], question);
  expect(result.text).not.toContain(wording);
  expect(result.text).toContain("ต้องการลงขายหรือลงจอง A-1234 คะ?");
});

it("does not display an older product in a question about the current item", () => {
  const primary = { alias: "s1", messageId: "current", text: "A9999 ลูกค้าเอาค่ะ" };
  const prior = { alias: "s2", messageId: "earlier", text: "A1234 ลูกค้าเอาค่ะ" };
  const question = { kind: "sale-or-reserve", productId: "A1234", sourceRefs: ["s2"], wording: "A-1234 จะขายหรือจองดีคะ?" };
  const result = validateInference({ actions: [], question }, [primary, prior], timestamp, primary);
  expect(result.text).toContain("ขอรายละเอียดเพิ่มเติมอีกครั้งค่ะ");
  expect(result.text).not.toContain("A-1234");
});

it("accepts Thai wording for a grounded price question and a general clarification", () => {
  const amount = "ราคาขายที่ถูกต้องของ A-1234 คือเท่าไหร่คะ?";
  expect(preview("A1234 ราคาไหนถูก", [], { kind: "confirm-price", productId: "A1234", sourceRefs: ["s1"], wording: amount }).text).toContain(amount);
  const request = "อยากให้ช่วยทำรายการอะไรครับ?";
  expect(preview("ช่วยหน่อย", [], { kind: "request", sourceRefs: ["s1"], wording: request }).text).toContain(request);
  expect(preview("ช่วยหน่อย", [], { kind: "request", sourceRefs: ["s99"], wording: request }).text).not.toContain(request);
});
