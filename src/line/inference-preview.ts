import { z } from "zod";
import { bangkokDay, shiftDay, validDay } from "../messenger/parser";
import { inventoryStatusCommands } from "./inventory-status-rules";

export const noRecording = "ยังไม่มีการบันทึกข้อมูล";
export const inferenceUnavailable = `ตอนนี้อ่านคำขอไม่ได้ค่ะ กรุณาลองแท็กใหม่หรือใช้คำสั่งด้วยตนเอง\n${noRecording}`;

const productId = z.string().regex(/^A-?[1-9]\d{0,14}$/i).transform(value => `A-${value.replace(/^A-?/i, "")}`);
const whole = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const day = z.string().regex(/^(?!0000)\d{4}-\d{2}-\d{2}$/).refine(validDay);
const sourceRefs = z.array(z.string().regex(/^s[1-9]\d?$/)).min(1).max(10);
const schema = <I extends string, S extends z.ZodRawShape>(intent: I, fields: S) =>
  z.strictObject({ intent: z.literal(intent), inputs: z.strictObject(fields).partial(), sourceRefs });
const inventoryFields = { productId, status: z.enum(["set", "release"]) };
const schedule = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("immediate") }),
  z.strictObject({ mode: z.literal("scheduled"), day: z.union([z.enum(["today", "tomorrow"]), day]).optional(), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/) }),
]);
const actions = {
  search: schema("search", { productId }),
  "mess-overview": schema("mess-overview", { page: whole }),
  report: schema("report", { date: day, page: whole }),
  soldout: schema("soldout", { productId, price: whole }),
  reserve: schema("reserve", inventoryFields),
  trade: schema("trade", inventoryFields),
  rent: schema("rent", inventoryFields),
  mess: schema("mess", { productId, schedule }),
  delivery: schema("delivery", { productId, method: z.enum(["jt", "ems"]) }),
  pickup: schema("pickup", { productId }),
};
const knownIntent = z.enum(Object.keys(actions) as [keyof typeof actions, ...(keyof typeof actions)[]]);
const questionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("sale-or-reserve"), productId, sourceRefs, wording: z.unknown().optional() }),
  z.strictObject({ kind: z.literal("confirm-price"), productId, sourceRefs, wording: z.unknown().optional() }),
  z.strictObject({ kind: z.literal("request"), sourceRefs: sourceRefs.optional(), wording: z.unknown().optional() }),
]);
type Clarification = z.infer<typeof questionSchema>;

const clarificationWording = {
  "sale-or-reserve": /^(?:(?:สำหรับ|สินค้า)? ?@ ?)?(?:ต้องการ(?:ให้)?|อยาก|จะ|ขอถามว่า|หมายถึง)? ?(?:ลงขาย|ขาย)(?:เลย)? ?หรือ ?(?:ลงจอง|จอง)(?:ไว้)?(?: ?@)?(?: ?ดี)? ?(?:คะ|ครับ|ไหม|หรือเปล่า)\??$/,
  "confirm-price": /^(?:ขอทราบราคาขาย(?:ที่ถูกต้อง)?ของ ?@ ?(?:ได้ไหม|อีกครั้งได้ไหม)|ราคาขาย(?:ที่ถูกต้อง)?ของ ?@ ?(?:คือ|เป็น)? ?(?:เท่าไหร่|เท่าไร|ราคาไหน)|(?:สำหรับ )?@ ?(?:ขายราคา|ราคาขาย(?:ที่ถูกต้อง)?)(?:คือ)? ?(?:เท่าไหร่|เท่าไร)) ?(?:คะ|ครับ)\??$/,
  request: /^(?:ขอทราบว่า)? ?(?:ต้องการ|อยาก)ให้(?:ช่วย|บอทช่วย)(?:ทำ)?(?:รายการ|คำสั่ง)?อะไร(?:เพิ่ม)? ?(?:คะ|ครับ)\??$/,
} satisfies Record<Clarification["kind"], RegExp>;

function validatedWording(question: Clarification) {
  const wording = question.wording;
  if (typeof wording !== "string" || wording.length > 120 || /[@\r\n]/.test(wording)) return;
  const sentence = "productId" in question ? wording.replaceAll(question.productId, "@") : wording;
  if ("productId" in question && (sentence.indexOf("@") < 0 || sentence.indexOf("@") !== sentence.lastIndexOf("@"))) return;
  if (clarificationWording[question.kind].test(sentence)) return wording;
}
const envelope = z.strictObject({ actions: z.array(z.unknown()).max(10), question: z.unknown().refine(value => value !== undefined) });
const candidate = z.object({ intent: knownIntent, sourceRefs: sourceRefs.optional().catch(undefined) });
const unsupported = z.enum(["revert", "upload", "docs", "help", "testsearch", "testsoldout", "testreport", "testupload", "testdocs"]);

export type InferenceSource = { alias: string; messageId: string; text?: string };
export type PreviewAction = z.infer<(typeof actions)[keyof typeof actions]> & { missing: string[] };
export type InferencePreview = { actions: PreviewAction[]; sourceIds: string[]; text: string };

const labels = { productId: "รหัสสินค้า", price: "ราคาขาย", status: "สถานะที่ต้องการ", schedule: "เวลาส่งแมส", method: "วิธีจัดส่ง" } as const;
const explicitSale = /ขายแล้ว|ลงขาย|ขายได้|ขายไปแล้ว|(?:ตัวนี้|A-?\d+)\s*ขาย\s*\d/i;
const explicitCorrection = /(?:ราคา(?:เมื่อกี้|เดิม)?ผิด|(?:แก้|เปลี่ยน)ราคา|ราคาที่ถูก|ขอแก้)/i;
const hypothetical = /ถ้า|สมมติ|หรือไม่|ได้ไหม|ได้มั้ย|ได้หรือเปล่า|\?/;
const intentText = {
  search: /หา|ค้น|เช็ก|เช็ค|ดู(?:รหัส|สินค้า|ข้อมูล)/,
  "mess-overview": /(?:คิว|รายการ|ตาราง|ดู|กี่).*แมส|แมส.*(?:คิว|รายการ|ตาราง|กี่)/,
  report: /รายงาน|ยอดขาย|สรุปยอด/,
  soldout: explicitSale,
  reserve: /จอง/,
  trade: /เทรด|แลก/,
  rent: /เช่า/,
  mess: /แมส|messenger/i,
  delivery: /ส่ง|จัดส่ง|EMS|J&T/i,
  pickup: /รับเอง|รับสินค้าเอง|มารับ|นัดรับ/,
} satisfies Record<keyof typeof actions, RegExp>;
const releasePrefix = /(?:ปลด|ยกเลิก|เลิก|คืนสถานะ|กลับเข้า)[ \t]*(?:(?:การ|สถานะ|จาก)[ \t]*)?/;
const releaseText = {
  reserve: new RegExp(`${releasePrefix.source}จอง`),
  trade: new RegExp(`${releasePrefix.source}(?:เทรด|แลก)`),
  rent: new RegExp(`${releasePrefix.source}เช่า`),
};
const negative = /(?:ไม่(?:ต้อง|ได้)?|อย่า|ห้าม)[ \t]*(?:(?:เพิ่ง|พึ่ง|ให้|ต้อง|ช่วย)[ \t]*)*/;
const negatedActions = {
  search: /(?:หา|ค้น|เช็ก|เช็ค|ดู[ \t]*(?:รหัส|สินค้า|ข้อมูล))/,
  "mess-overview": /(?:ดู[ \t]*)?(?:คิว|รายการ|ตาราง)[ \t]*(?:แมส|messenger)|ดู[ \t]*(?:แมส|messenger)(?:[ \t]*(?:คิว|รายการ|ตาราง))?/,
  report: /(?:(?:ขอ|ดู|ทำ|ส่ง|เปิด)[ \t]*)?(?:รายงาน|ยอดขาย|สรุปยอด(?:ขาย)?)/,
  soldout: /(?:(?:ลง|บันทึก)[ \t]*)?ขาย/,
  reserve: new RegExp(`${releaseText.reserve.source}|(?:ลง[ \\t]*)?จอง`),
  trade: new RegExp(`${releaseText.trade.source}|(?:ลง[ \\t]*)?(?:เทรด|แลก)`),
  rent: new RegExp(`${releaseText.rent.source}|(?:ลง[ \\t]*)?เช่า`),
  mess: /(?:(?:ลง|จัดส่ง|ส่ง|จัด|เรียก)[ \t]*)?(?:แมส|messenger)/,
  delivery: /(?:จัดส่ง|ส่ง)(?![ \t]*(?:แมส|messenger|รายงาน))|EMS|J[ \t]*&[ \t]*T/,
  pickup: /รับ(?:สินค้า)?เอง|มารับ|นัดรับ/,
} satisfies Record<keyof typeof actions, RegExp>;
const negatedPhrase = (action: string, flags: string) => new RegExp(`${negative.source}(?:${action})`, flags);
const negatedIntents = Object.fromEntries(knownIntent.options.map(intent =>
  [intent, negatedPhrase(negatedActions[intent].source, "i")],
));
const negatedPhrases = negatedPhrase(Object.values(negatedActions).map(pattern => pattern.source).join("|"), "gi");

function statesIntent(intent: keyof typeof actions, text: string) {
  return !negatedIntents[intent]!.test(text) && !hypothetical.test(text)
    && intentText[intent].test(text.replace(negatedPhrases, " "));
}

export function inferenceFailureFor(text: string) {
  const matches = knownIntent.options.filter(intent => statesIntent(intent, text));
  return matches.length === 1
    ? `ตอนนี้อ่านคำขอไม่ได้ค่ะ กรุณาลองแท็กใหม่หรือใช้ /${matches[0]} ด้วยตนเอง\n${noRecording}`
    : inferenceUnavailable;
}

const deposit = /มัดจำ|เงินจอง|ยอดจอง|deposit/i;
const numeric = (text: string) => Array.from(text.matchAll(/(?<![\d.,+−-])(?:\d{1,3}(?:,\d{3})+|\d+)(?![\d.,])/g), match => Number(match[0].replaceAll(",", "")));

export function mentionedProducts(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(/(?<![A-Za-z0-9])A-?([1-9]\d{0,14})(?![\dA-Za-z])/giu), match => `A-${match[1]}`))];
}

const courier = /(?:ลง|จัดส่ง|ส่ง|จัด|เรียก)?[ \t]*(?:แมส|messenger)/gi;
const otherSaleAction = /ส่ง|จอง|เช่า|เทรด|แลก|รับ(?:สินค้า)?เอง|มารับ|นัดรับ/;
const cancelSale = /(?:ยกเลิก|เลิก)(?:การ)?(?:ลง)?ขาย/;
const negatedCorrection = negatedPhrase("(?:แก้|เปลี่ยน)ราคา", "i");
const amount = "(?:[1-9]\\d{0,2}(?:,\\d{3})+|[1-9]\\d*)";
const amountSuffix = "(?:\\s*บาท)?(?:\\s*(?:นะ(?:คะ|ครับ)?|ค่ะ|คะ|ครับ))?";
const bareAmount = new RegExp(`^${amount}${amountSuffix}$`);
const priceOnlyCorrection = new RegExp(
  `^(?:A-?[1-9]\\d*\\s*)?(?:ราคา(?:เมื่อกี้|เดิม)?ผิด\\s*(?:ขอ)?แก้เป็น|(?:ขอ)?(?:แก้|เปลี่ยน)ราคา(?:ขาย)?(?:เป็น)?|ราคาที่ถูก(?:ต้อง)?(?:คือ)?)\\s*${amount}${amountSuffix}$`, "i",
);
const saleAmounts = (text: string) =>
  numeric(text.replace(/A-?[1-9]\d*|\d{1,2}[:.]\d{2}|\d{1,2}\s*(?:โมง|ทุ่ม)/gi, ""));

export function singleSaleProduct(text: string) {
  const products = mentionedProducts(text);
  const sales = text.match(new RegExp(explicitSale.source, "gi"));
  const prices = saleAmounts(text);
  return products.length === 1 && sales?.length === 1 && statesIntent("soldout", text) && !cancelSale.test(text)
    && !deposit.test(text) && !/หรือ/.test(text) && !otherSaleAction.test(text.replace(courier, " "))
    && prices.length === 1 && whole.safeParse(prices[0]).success && hasSalePrice(prices[0]!, [text])
    ? products[0]!
    : null;
}

type SaleFollowup = { kind: "competing-price" | "unclear-correction" } | { kind: "correction"; price: number };

export function saleFollowup(request: string, product: string): SaleFollowup | null {
  if (bareAmount.test(request)) return { kind: "competing-price" };
  if (!explicitCorrection.test(request) || mentionedProducts(request).some(id => id !== product)) return null;
  const prices = numeric(request.replace(/A-?[1-9]\d*/gi, ""));
  if ((!statesIntent("soldout", request) && !priceOnlyCorrection.test(request))
    || deposit.test(request) || otherSaleAction.test(request) || cancelSale.test(request)
    || negatedCorrection.test(request) || /แมส|messenger|หรือ|ไม่ใช่/i.test(request)
    || prices.length !== 1 || !whole.safeParse(prices[0]).success) return { kind: "unclear-correction" };
  return { kind: "correction", price: prices[0]! };
}

export function renderSaleCorrection(value: unknown, expected: { productId: string; price: number; sourceRefs: [string, string] }, timestamp: number) {
  const parsed = envelope.safeParse(value);
  if (!parsed.success || parsed.data.question !== null || parsed.data.actions.length !== 1) return;
  const action = actions.soldout.safeParse(parsed.data.actions[0]).data;
  if (!action || action.inputs.productId !== expected.productId || action.inputs.price !== expected.price
    || action.sourceRefs.length !== expected.sourceRefs.length
    || !expected.sourceRefs.every(ref => action.sourceRefs.includes(ref))) return;
  return ["ตัวอย่างคำสั่งที่ตีความได้", describe({ ...action, missing: [] }, bangkokDay(timestamp)), noRecording].join("\n");
}

function hasSalePrice(price: number, texts: string[]) {
  const labeledPrices = (text: string) => Array.from(text.matchAll(/ราคาขาย\s*[:=]?\s*((?:\d{1,3}(?:,\d{3})+|\d+))(?![\d.,])/g), match => Number(match[1]!.replaceAll(",", "")));
  if (texts.some(text => deposit.test(text) && !labeledPrices(text).includes(price)
    && text.split(/\n/).some(line => deposit.test(line) && numeric(line.replace(/A-?[1-9]\d*/gi, "")).includes(price)))) return false;
  const prices = texts.flatMap(text => {
    if (!explicitSale.test(text) || hypothetical.test(text)) return [];
    const labeled = labeledPrices(text);
    if (deposit.test(text) || labeled.length) return labeled;
    return text.split(/\n/).filter(line => explicitSale.test(line)).flatMap(line =>
      saleAmounts(line));
  });
  return prices.length > 0 && prices.every(amount => amount === price);
}

function mentionsTime(text: string, time: string) {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  if (new RegExp(`(?<!\\d)0?${hours}[:.]${time.slice(3)}(?!\\d)`).test(text)) return true;
  if (minutes !== 0) return false;
  const clockHours = ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า", "สิบ", "สิบเอ็ด"];
  if (hours === 0) return /เที่ยงคืน/.test(text);
  if (hours === 12) return /เที่ยง(?!คืน)/.test(text);
  if (hours === 13) return /บ่ายโมง/.test(text);
  if (hours > 13 && hours < 17) return text.includes(`บ่าย${clockHours[hours - 12]}`);
  if (hours >= 19) return text.includes(`${clockHours[hours - 18]}ทุ่ม`);
  return text.includes(`${clockHours[hours % 12]}โมง${hours >= 17 ? "เย็น" : "เช้า"}`)
    || new RegExp(`(?<!\\d)${hours}\u0020*โมง`).test(text);
}

function mentionsDay(text: string, date: string, today: string) {
  const [year, month, dateOfMonth] = date.split("-").map(Number);
  return text.includes(date) || text.includes(`${dateOfMonth}/${month}/${year}`)
    || text.includes(`${dateOfMonth}/${month}/${year! + 543}`)
    || (date === today && /วันนี้/.test(text))
    || (date === shiftDay(today, 1) && /พรุ่งนี้/.test(text))
    || (date === shiftDay(today, -1) && /เมื่อวาน/.test(text));
}

function validateAction(action: z.infer<(typeof actions)[keyof typeof actions]>, texts: string[], today: string): string[] {
  const { inputs } = action;
  const missing: string[] = [];
  if (!["report", "mess-overview"].includes(action.intent)) {
    if (!("productId" in inputs) || !texts.some(text => mentionedProducts(text).includes(inputs.productId!))) missing.push(labels.productId);
  }
  if ("page" in inputs && !texts.some(text => new RegExp(`(?:หน้า|page)\\s*${inputs.page}(?!\\d)`, "i").test(text))) missing.push("เลขหน้า");
  switch (action.intent) {
    case "report":
      if (action.inputs.date && !texts.some(text => mentionsDay(text, action.inputs.date!, today))) missing.push("วันที่รายงาน");
      break;
    case "soldout":
      if (!action.inputs.price || !hasSalePrice(action.inputs.price, texts)) missing.push(labels.price);
      break;
    case "reserve":
    case "trade":
    case "rent":
      if (!action.inputs.status || (action.inputs.status === "release" && !texts.some(text => releaseText[action.intent].test(text)))) missing.push(labels.status);
      break;
    case "mess": {
      const time = action.inputs.schedule;
      if (!time || !texts.some(text => time.mode === "immediate" ? /แมส(?:เลย|ตอนนี้)|ทันที/.test(text) :
        mentionsTime(text, time.time) && (time.day === "tomorrow" ? /พรุ่งนี้/.test(text) :
          !time.day || time.day === "today" ? !/พรุ่งนี้|เมื่อวาน|มะรืน/.test(text) : mentionsDay(text, time.day, today)))) missing.push(labels.schedule);
      break;
    }
    case "delivery": {
      const method = action.inputs.method;
      if (!method || !texts.some(text => (method === "ems" ? /\bEMS\b|อีเอ็มเอส/i : /\bJ\s*[&.]?\s*T\b|เจแอนด์ที/i).test(text))) missing.push(labels.method);
      break;
    }
  }
  return missing;
}

function describe(action: PreviewAction, today: string) {
  const lines = [`/${action.intent}`];
  const { inputs, missing } = action;
  if ("productId" in inputs && inputs.productId && !missing.includes(labels.productId)) lines.push(inputs.productId);
  if ("page" in inputs && inputs.page && !missing.includes("เลขหน้า")) lines.push(`หน้า ${inputs.page}`);
  if (action.intent === "soldout" && action.inputs.price && !missing.includes(labels.price)) lines.push(`฿${action.inputs.price.toLocaleString("en-US")}`);
  if (action.intent === "report" && !missing.includes("วันที่รายงาน")) lines.push(action.inputs.date ?? today);
  if (action.intent === "mess-overview") lines.push(today);
  if (action.intent === "mess" && action.inputs.schedule && !missing.includes(labels.schedule)) {
    const time = action.inputs.schedule;
    lines.push(time.mode === "immediate" ? "ส่งทันที" : `${time.day === "tomorrow" ? shiftDay(today, 1) : !time.day || time.day === "today" ? today : time.day} ${time.time} น.`);
  }
  if (action.intent === "delivery" && action.inputs.method && !missing.includes(labels.method)) lines.push(action.inputs.method === "jt" ? "J&T" : "EMS");
  if (action.intent === "pickup") lines.push("รับสินค้าเอง");
  if (action.intent === "reserve" || action.intent === "trade" || action.intent === "rent") {
    if (!missing.includes(labels.status)) lines.push(action.inputs.status === "release" ? "In" : inventoryStatusCommands[action.intent]);
  }
  if (missing.length) lines.push(`กรุณาระบุ${missing.join(" และ ")}ค่ะ`);
  return lines.join(" · ");
}

export function validateInference(value: unknown, sources: readonly InferenceSource[], timestamp: number, primary?: InferenceSource | null): InferencePreview {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) return { actions: [], sourceIds: [], text: inferenceUnavailable };
  const today = bangkokDay(timestamp);
  const primaryText = primary?.text ?? "";
  const byAlias = new Map(sources.map(source => [source.alias, source]));
  const sourceIds = new Set<string>();
  const accepted: PreviewAction[] = [];
  const lines: string[] = [];
  const resolve = (refs: string[]) => {
    const found = refs.flatMap(ref => byAlias.get(ref) ?? []);
    return found.length === refs.length && new Set(refs).size === refs.length ? found : null;
  };
  for (const item of parsed.data.actions) {
    const proposal = candidate.safeParse(item).data;
    const label = proposal?.intent;
    const evidence = proposal?.sourceRefs ? resolve(proposal.sourceRefs) : null;
    if (label && (negatedIntents[label]!.test(primaryText)
      || (primary === undefined && evidence?.some(source => negatedIntents[label]!.test(source.text ?? ""))))) continue;
    const action = label ? actions[label].safeParse(item).data : undefined;
    if (!action || !evidence || (primary && !action.sourceRefs.includes(primary.alias))) {
      const manual = label ?? (typeof item === "object" && item !== null && "intent" in item ? unsupported.safeParse(item.intent).data : undefined);
      const guidance = label === "mess" && !action ? "กรุณาระบุรหัสสินค้าและเวลาส่งแมสใหม่ค่ะ" : "กรุณาระบุข้อมูลใหม่";
      lines.push(manual ? `ตรวจสอบ /${manual} ไม่ได้ค่ะ ${guidance} หรือใช้ /${manual} ด้วยตนเอง` : "มีคำขอที่ตรวจสอบไม่ได้ค่ะ กรุณาระบุคำสั่งใหม่");
      continue;
    }
    const texts = evidence.flatMap(source => source.text ?? []);
    if ((primary !== undefined && !statesIntent(action.intent, primaryText))
      || !texts.some(text => statesIntent(action.intent, text))) {
      lines.push(`ต้องการใช้ /${action.intent} จริงไหมคะ?`);
      continue;
    }
    evidence.forEach(source => sourceIds.add(source.messageId));
    const missing = validateAction(action, texts, today);
    if (primaryText && (action.intent === "reserve" || action.intent === "trade" || action.intent === "rent")
      && action.inputs.status && !missing.includes(labels.status)
      && releaseText[action.intent].test(primaryText) !== (action.inputs.status === "release")) missing.push(labels.status);
    const anchoredProducts = primaryText ? mentionedProducts(primaryText) : [];
    if (anchoredProducts.length && "productId" in action.inputs && action.inputs.productId
      && !anchoredProducts.includes(action.inputs.productId) && !missing.includes(labels.productId)) missing.push(labels.productId);
    const preview = { ...action, inputs: { ...action.inputs }, missing } as PreviewAction;
    for (const [key, label] of Object.entries({ ...labels, page: "เลขหน้า", date: "วันที่รายงาน" })) {
      if (missing.includes(label)) delete (preview.inputs as Record<string, unknown>)[key];
    }
    accepted.push(preview);
    lines.push(describe(preview, today));
  }
  const question = questionSchema.safeParse(parsed.data.question).data;
  if (question) {
    const evidence = question.sourceRefs && resolve(question.sourceRefs);
    const anchored = evidence && (primary === undefined || (primary !== null && evidence.some(source => source.alias === primary.alias)));
    const canUseWording = anchored && !hypothetical.test(primaryText);
    if (question.kind === "request") {
      if (canUseWording) evidence.forEach(source => sourceIds.add(source.messageId));
      lines.push((canUseWording && validatedWording(question)) || "ต้องการให้ช่วยทำรายการอะไรคะ?");
    } else if (canUseWording && (primary ? [primary] : evidence).some(source => {
      const text = source.text ?? "";
      return mentionedProducts(text).includes(question.productId) && !negatedIntents.soldout!.test(text)
        && (question.kind !== "sale-or-reserve" || !negatedIntents.reserve!.test(text));
    })) {
      evidence.forEach(source => sourceIds.add(source.messageId));
      const fallback = question.kind === "sale-or-reserve" ? `ต้องการลงขายหรือลงจอง ${question.productId} คะ?`
        : `ขอราคาขายที่ถูกต้องของ ${question.productId} อีกครั้งค่ะ`;
      lines.push(validatedWording(question) ?? fallback);
    } else lines.push("ขอรายละเอียดเพิ่มเติมอีกครั้งค่ะ");
  } else if (parsed.data.question !== null) lines.push("ขอรายละเอียดเพิ่มเติมอีกครั้งค่ะ");
  if (!lines.length) lines.push("ยังไม่พบคำขอที่ชัดเจนค่ะ กรุณาระบุสิ่งที่ต้องการ");
  return { actions: accepted, sourceIds: [...sourceIds], text: ["ตัวอย่างคำสั่งที่ตีความได้", ...lines, noRecording].join("\n") };
}
