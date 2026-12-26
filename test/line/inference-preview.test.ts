import { describe, expect, it } from "vitest";
import { inferenceUnavailable, noRecording, validateInference } from "../../src/line/inference-preview";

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
