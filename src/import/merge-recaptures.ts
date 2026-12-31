import { z } from "zod";
import type { Fetcher } from "../env";
import { productFieldFetch, productFieldMapSchema } from "../shared/product-field-map";

const productImagesField = "Product Images";

const AttachmentSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  url: z.string().url().optional(),
});
const AttachmentIdentitySchema = AttachmentSchema.omit({ url: true });
const ProductSchema = z.object({
  id: z.string().min(1),
  fields: z.object({ [productImagesField]: z.array(AttachmentSchema).default([]) }),
});
const RecaptureSchema = z.object({
  id: z.string().min(1),
  fields: z.object({
    "System Group ID": z.string().optional(),
    "Upload Date": z.string().optional(),
    "Recapture Images": z.array(AttachmentSchema).default([]),
    "Expected Photo Count": z.number().int().positive().optional(),
    Product: z.array(z.string().min(1)).default([]),
    "Applied At": z.string().optional(),
    "Merge Plan": z.string().optional(),
  }),
});
const PageSchema = z.object({
  records: z.array(z.object({
    id: z.string().min(1),
    fields: z.object({
      "Merge Plan": z.string().optional(),
      "Upload Date": z.string().optional(),
      "System Group ID": z.string().optional(),
      Product: z.array(z.string()).optional(),
    }).default({}),
  })),
  offset: z.string().min(1).optional(),
});
const MergePlanSchema = z.object({
  version: z.literal(1),
  productRecordId: z.string().min(1),
  baseline: z.array(AttachmentIdentitySchema),
  sources: z.array(AttachmentIdentitySchema).min(1),
});
const ConfigSchema = z.object({
  AIRTABLE_BASE_ID: z.string().trim().min(1),
  AIRTABLE_TOKEN: z.string().trim().min(1),
  AIRTABLE_PRODUCTS_TABLE_ID: z.string().trim().min(1),
  AIRTABLE_RECAPTURES_TABLE_ID: z.string().trim().min(1),
  AIRTABLE_PRODUCT_FIELD_MAP: productFieldMapSchema.optional(),
});

export type MergeRecaptureEnv = z.input<typeof ConfigSchema>;
type Attachment = z.infer<typeof AttachmentSchema>;
type MergePlan = z.infer<typeof MergePlanSchema>;
type Recapture = z.infer<typeof RecaptureSchema>;
type DesiredAttachment =
  | { id: string; filename: string; kind: "existing" }
  | { url: string; filename: string; kind: "upload" };

const ExpectedAttachmentSchema = z.discriminatedUnion("kind", [
  AttachmentIdentitySchema.extend({ kind: z.literal("existing") }),
  z.object({ kind: z.literal("upload"), filename: z.string().min(1) }),
]);
type ExpectedAttachment = z.infer<typeof ExpectedAttachmentSchema>;
export const mergeWriteIntentSchema = z.object({
  recordId: z.string().min(1),
  plan: MergePlanSchema,
  expected: z.array(ExpectedAttachmentSchema).min(1),
});
export type MergeWriteIntent = z.infer<typeof mergeWriteIntentSchema>;

type ManualWrite = {
  intent: MergeWriteIntent | null;
  assertActive(): Promise<void>;
  beginWrite(intent: MergeWriteIntent): Promise<void>;
  rejectWrite(): Promise<void>;
};

export interface MergeRecaptureSummary {
  scanned: number;
  applied: number;
  skipped: number;
  failed: number;
  results: Array<{
    recordId: string;
    status: "applied" | "skipped" | "failed";
    detail: string;
  }>;
}

function identity(attachment: Attachment): { id: string; filename: string } {
  return { id: attachment.id, filename: attachment.filename };
}

function assertUniqueIds(attachments: Array<{ id: string }>): void {
  if (new Set(attachments.map((attachment) => attachment.id)).size !== attachments.length) {
    throw new Error("Attachment IDs must be unique");
  }
}

function assertPlanMatches(plan: MergePlan, recapture: Recapture, productId: string): void {
  assertUniqueIds(plan.baseline);
  assertUniqueIds(plan.sources);
  if (
    plan.productRecordId !== productId ||
    recapture.fields["Expected Photo Count"] !== plan.sources.length ||
    JSON.stringify(plan.sources) !== JSON.stringify(recapture.fields["Recapture Images"].map(identity))
  ) {
    throw new Error("Product link or recapture images changed after the merge plan was saved");
  }
}

function desiredAttachments(plan: MergePlan, current: Attachment[], sources: Attachment[]): DesiredAttachment[] {
  assertUniqueIds(current);
  const currentById = new Map(current.map((attachment) => [attachment.id, attachment]));
  const baselineIds = new Set(plan.baseline.map((attachment) => attachment.id));
  for (const original of plan.baseline) {
    if (currentById.get(original.id)?.filename !== original.filename) {
      throw new Error("An original product attachment was removed or renamed; merge remains pending");
    }
  }
  const baselineOrder = current.filter((attachment) => baselineIds.has(attachment.id)).map(identity);
  if (JSON.stringify(baselineOrder) !== JSON.stringify(plan.baseline)) {
    throw new Error("Original product attachment order changed; merge remains pending");
  }

  // Filenames are the content-addressed R2 keys, so equal names identify equal photos.
  const available = new Map<string, Attachment[]>();
  for (const attachment of current) {
    if (baselineIds.has(attachment.id)) continue;
    const matches = available.get(attachment.filename) ?? [];
    matches.push(attachment);
    available.set(attachment.filename, matches);
  }
  const reusedIds = new Set<string>();
  const recaptureAttachments = sources.map((source): DesiredAttachment => {
    const existing = available.get(source.filename)?.shift();
    if (existing) {
      reusedIds.add(existing.id);
      return { kind: "existing", id: existing.id, filename: existing.filename };
    }
    if (!source.url) throw new Error(`Recapture attachment ${source.id} has no fresh download URL`);
    return { kind: "upload", url: source.url, filename: source.filename };
  });
  return [
    ...current.filter((attachment) => !reusedIds.has(attachment.id)).map((attachment): DesiredAttachment => ({
      kind: "existing", id: attachment.id, filename: attachment.filename,
    })),
    ...recaptureAttachments,
  ];
}

function matchesDesired(current: Attachment[], desired: ExpectedAttachment[]): boolean {
  return (
    current.length === desired.length &&
    new Set(current.map((attachment) => attachment.id)).size === current.length &&
    current.every((attachment, index) => {
      const expected = desired[index];
      return expected !== undefined && attachment.filename === expected.filename &&
        (expected.kind === "upload" || attachment.id === expected.id);
    })
  );
}

export async function runMergeRecapture(options: {
  env: MergeRecaptureEnv;
  target?: { recordId: string; productRecordId: string; systemGroupId: string };
  fetch?: Fetcher;
  manualWrite?: ManualWrite;
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
  log?: (message: string) => void;
}): Promise<MergeRecaptureSummary> {
  const parsedConfig = ConfigSchema.safeParse(options.env);
  if (!parsedConfig.success) {
    throw new Error(`Invalid merge configuration: ${parsedConfig.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  }
  const config = parsedConfig.data;
  if (config.AIRTABLE_PRODUCTS_TABLE_ID === config.AIRTABLE_RECAPTURES_TABLE_ID) {
    throw new Error("Products and Product Recaptures must be different tables");
  }
  const fetcher = productFieldFetch(options.fetch ?? fetch, {
    airtableBaseId: config.AIRTABLE_BASE_ID,
    airtableProductsTableId: config.AIRTABLE_PRODUCTS_TABLE_ID,
    airtableProductFieldMap: config.AIRTABLE_PRODUCT_FIELD_MAP,
  });
  const headers = { Authorization: `Bearer ${config.AIRTABLE_TOKEN}`, "content-type": "application/json" };
  const base = `https://api.airtable.com/v0/${encodeURIComponent(config.AIRTABLE_BASE_ID)}`;
  const productsUrl = `${base}/${encodeURIComponent(config.AIRTABLE_PRODUCTS_TABLE_ID)}`;
  const recapturesUrl = `${base}/${encodeURIComponent(config.AIRTABLE_RECAPTURES_TABLE_ID)}`;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let requested = false;

  const manualWrite = options.manualWrite;
  const intent = manualWrite?.intent;

  async function request<T>(url: string, schema: z.ZodType<T>, fields?: object, productWrite?: MergeWriteIntent): Promise<T> {
    if (requested) await sleep(250);
    requested = true;
    if (fields !== undefined) {
      if (productWrite) await manualWrite?.beginWrite(productWrite);
      else await manualWrite?.assertActive();
    }
    const response = await fetcher(url, {
      headers,
      ...(fields === undefined ? {} : { method: "PATCH", body: JSON.stringify({ fields }) }),
    });
    if (!response.ok) {
      // A transport error or server failure can occur after Airtable has accepted the PATCH.
      if (productWrite && [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(response.status)) {
        await manualWrite?.rejectWrite();
      }
      throw new Error(`Airtable ${fields ? "PATCH" : "GET"} failed with status ${response.status}`);
    }
    return schema.parse(await response.json());
  }

  async function readRecapture(recordId: string): Promise<Recapture> {
    const record = await request(`${recapturesUrl}/${encodeURIComponent(recordId)}`, RecaptureSchema);
    if (record.id !== recordId) throw new Error("Airtable returned a different recapture record");
    if (options.target && (record.fields.Product.length !== 1 || record.fields.Product[0] !== options.target.productRecordId ||
      record.fields["System Group ID"] !== options.target.systemGroupId)) throw new Error("Target recapture identity changed");
    return record;
  }

  const records = new Map<string, z.infer<typeof PageSchema>["records"][number]>();
  const seenOffsets = new Set<string>();
  let offset: string | undefined;
  if (options.target) {
    records.set(options.target.recordId, { id: options.target.recordId, fields: {} });
  } else do {
    const url = new URL(recapturesUrl);
    url.searchParams.set("filterByFormula", "{Applied At}=BLANK()");
    url.searchParams.set("pageSize", "100");
    url.searchParams.set("sort[0][field]", "Upload Date");
    url.searchParams.set("sort[0][direction]", "asc");
    url.searchParams.set("sort[1][field]", "System Group ID");
    url.searchParams.set("sort[1][direction]", "asc");
    if (offset) url.searchParams.set("offset", offset);
    const page = await request(url.toString(), PageSchema);
    for (const record of page.records) records.set(record.id, record);
    offset = page.offset;
    if (offset && seenOffsets.has(offset)) throw new Error("Airtable repeated a pagination offset");
    if (offset) seenOffsets.add(offset);
  } while (offset);

  const summary: MergeRecaptureSummary = { scanned: 0, applied: 0, skipped: 0, failed: 0, results: [] };
  const blockedProducts = new Set<string>();
  const orderedRecords = [...records.values()].sort((left, right) => {
    const plannedFirst = Number(Boolean(right.fields["Merge Plan"])) - Number(Boolean(left.fields["Merge Plan"]));
    return plannedFirst || (left.fields["Upload Date"] ?? "").localeCompare(right.fields["Upload Date"] ?? "") ||
      (left.fields["System Group ID"] ?? "").localeCompare(right.fields["System Group ID"] ?? "") ||
      left.id.localeCompare(right.id);
  });
  for (const listed of orderedRecords) {
    const recordId = listed.id;
    let linkedProductId = listed.fields.Product?.length === 1 ? listed.fields.Product[0] : undefined;
    summary.scanned += 1;
    try {
      let recapture = await readRecapture(recordId);
      const fields = recapture.fields;
      linkedProductId = fields.Product.length === 1 ? fields.Product[0] : undefined;
      let skipped: string | undefined;
      if (fields["Applied At"] && !manualWrite) {
        if (options.target) {
          const plan = MergePlanSchema.parse(JSON.parse(fields["Merge Plan"] ?? "null"));
          assertPlanMatches(plan, recapture, options.target.productRecordId);
        }
        skipped = "Already applied";
      }
      else if (fields.Product.length !== 1) skipped = "Link exactly one Product before merging";
      else if (linkedProductId && blockedProducts.has(linkedProductId)) skipped = "An earlier batch for this Product failed; retry it before this batch";
      if (skipped) {
        summary.skipped += 1;
        summary.results.push({ recordId, status: "skipped", detail: skipped });
        options.log?.(`${recordId} skipped. ${skipped}`);
        continue;
      }
      if (!fields["System Group ID"]?.trim() || !fields["Upload Date"]?.trim()) {
        throw new Error("Recapture must have System Group ID and Upload Date");
      }
      if (fields["Expected Photo Count"] !== fields["Recapture Images"].length) {
        throw new Error("Recapture Images must match Expected Photo Count before merging");
      }
      const productId = fields.Product[0];
      if (!productId) throw new Error("Missing linked product");
      const productUrl = `${productsUrl}/${encodeURIComponent(productId)}`;
      let product = await request(productUrl, ProductSchema);
      if (product.id !== productId) throw new Error("Airtable returned a different product record");
      let plan: MergePlan;
      if ((intent || (manualWrite && fields["Applied At"])) && !fields["Merge Plan"]) throw new Error("Saved merge evidence is missing");
      if (intent && intent.recordId !== recordId) throw new Error("Saved recapture identity changed");
      if (fields["Merge Plan"]) {
        plan = MergePlanSchema.parse(JSON.parse(fields["Merge Plan"]));
      } else {
        plan = {
          version: 1,
          productRecordId: productId,
          baseline: product.fields[productImagesField].map(identity),
          sources: fields["Recapture Images"].map(identity),
        };
        assertPlanMatches(plan, recapture, productId);
        await request(`${recapturesUrl}/${encodeURIComponent(recordId)}`, z.unknown(), { "Merge Plan": JSON.stringify(plan) });
      }
      recapture = await readRecapture(recordId);
      if (recapture.fields["Applied At"] && !manualWrite) throw new Error("Recapture was applied during this run; merge stopped");
      if (recapture.fields.Product.length !== 1 || recapture.fields.Product[0] !== productId) {
        throw new Error("Product link changed during this run");
      }
      const storedPlan = MergePlanSchema.parse(JSON.parse(recapture.fields["Merge Plan"] ?? "null"));
      if (JSON.stringify(storedPlan) !== JSON.stringify(plan)) throw new Error("Saved merge plan did not verify");
      assertPlanMatches(plan, recapture, productId);
      product = await request(productUrl, ProductSchema);
      if (product.id !== productId) throw new Error("Airtable returned a different product record");
      let expected: ExpectedAttachment[];
      if (intent) {
        if (JSON.stringify(intent.plan) !== JSON.stringify(plan)) throw new Error("Merge Plan changed after the product write");
        expected = intent.expected;
        if (!matchesDesired(product.fields[productImagesField], expected)) throw new Error("The prior product write could not be verified");
      } else {
        const desired = desiredAttachments(plan, product.fields[productImagesField], recapture.fields["Recapture Images"]);
        expected = desired.map(attachment => attachment.kind === "existing" ? attachment : {
          kind: "upload", filename: attachment.filename,
        });
        if (!matchesDesired(product.fields[productImagesField], expected)) {
          if (recapture.fields["Applied At"]) throw new Error("The prior product write could not be verified");
          await request(productUrl, z.unknown(), {
            [productImagesField]: desired.map(attachment => attachment.kind === "existing"
              ? { id: attachment.id }
              : { url: attachment.url, filename: attachment.filename }),
          }, manualWrite ? { recordId, plan, expected } : undefined);
        }
      }
      const verified = await request(productUrl, ProductSchema);
      if (verified.id !== productId || !matchesDesired(verified.fields[productImagesField], expected)) {
        throw new Error("Product attachment read-back did not match the merge plan; merge remains pending");
      }
      const finalRecapture = await readRecapture(recordId);
      if (finalRecapture.fields.Product.length !== 1 || finalRecapture.fields.Product[0] !== productId) {
        throw new Error("Product link changed before Applied At could be saved");
      }
      assertPlanMatches(plan, finalRecapture, productId);
      if (finalRecapture.fields["Merge Plan"] !== recapture.fields["Merge Plan"]) {
        throw new Error("Merge Plan changed before Applied At could be saved");
      }
      if (!finalRecapture.fields["Applied At"]) {
        await request(`${recapturesUrl}/${encodeURIComponent(recordId)}`, z.unknown(), { "Applied At": now().toISOString() });
        const applied = await readRecapture(recordId);
        if (!applied.fields["Applied At"]) throw new Error("Applied At did not persist; retry will verify the product again");
        if (manualWrite) {
          assertPlanMatches(plan, applied, productId);
          if (applied.fields["Merge Plan"] !== finalRecapture.fields["Merge Plan"]) throw new Error("Merge Plan changed while saving Applied At");
        }
      }
      summary.applied += 1;
      summary.results.push({ recordId, status: "applied", detail: `Merged ${plan.sources.length} images into ${productId}` });
      options.log?.(`${recordId} applied to ${productId}.`);
    } catch (error) {
      if (linkedProductId) blockedProducts.add(linkedProductId);
      const detail = error instanceof Error ? error.message : String(error);
      summary.failed += 1;
      summary.results.push({ recordId, status: "failed", detail });
      options.log?.(`${recordId} failed. ${detail}`);
    }
  }
  return summary;
}
