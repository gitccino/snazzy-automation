import { productFieldFetch, type ProductFieldMap } from '../shared/product-field-map';
import { z } from "zod";
import type { Fetcher } from "../env";
import { OperationalError } from "../shared/errors";

const FindResponseSchema = z.object({
  records: z.array(
    z.object({
      id: z.string().min(1),
      fields: z.object({ "Product ID": z.string().min(1) }),
    }),
  ),
});

const CreateResponseSchema = z.object({
  id: z.string().min(1),
});

const VerifyResponseSchema = z.object({
  fields: z.object({
    "Product ID": z.string().min(1),
    "System Group ID": z.string().min(1),
    "Upload Date": z.string().min(1),
    "Product Images": z.array(z.object({ url: z.string().min(1), filename: z.string().optional() })).optional(),
  }),
});

export interface AirtableProductPayload {
  productId: string;
  systemGroupId: string;
  uploadDate: string;
  productImages: Array<{ url: string; filename: string }>;
}

export interface AirtableProductsClient {
  findBySystemGroupId(
    systemGroupId: string,
  ): Promise<{ recordId: string; productId: string } | null>;
  createProduct(payload: AirtableProductPayload): Promise<{ recordId: string }>;
  verifyProduct(
    recordId: string,
    expected: {
      productId: string;
      systemGroupId: string;
      uploadDate: string;
      imageCount: number;
      filenames?: string[];
    },
  ): Promise<boolean>;
  deleteProduct(recordId: string): Promise<void>;
}

function baseUrl(baseId: string, tableId: string): string {
  return `https://api.airtable.com/v0/${baseId}/${tableId}`;
}

async function throwOnError(response: Response, action: string): Promise<never> {
  const retryable = response.status === 429 || response.status >= 500;
  const code =
    response.status === 429 ? "airtable_rate_limited" : `airtable_${action}_failed`;
  throw new OperationalError(
    code,
    `Airtable ${action} failed with status ${response.status}`,
    retryable,
  );
}

async function parseAirtableJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  action: string,
): Promise<T> {
  try {
    return schema.parse(await response.json());
  } catch {
    throw new OperationalError(
      `airtable_${action}_invalid_response`,
      `Airtable returned a malformed ${action} response`,
      false,
    );
  }
}

export function createAirtableProductsClient(config: {
  baseId: string;
  tableId: string;
  token: string;
  fetch: Fetcher;
  fieldMap?: ProductFieldMap;
}): AirtableProductsClient {
  config = {...config, fetch:productFieldFetch(config.fetch,{airtableBaseId:config.baseId,airtableProductsTableId:config.tableId,airtableProductFieldMap:config.fieldMap})};
  const headers = {
    Authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
  };

  return {
    async findBySystemGroupId(systemGroupId) {
      const url = new URL(baseUrl(config.baseId, config.tableId));
      url.searchParams.set(
        "filterByFormula",
        `{System Group ID} = ${JSON.stringify(systemGroupId)}`,
      );
      url.searchParams.set("maxRecords", "2");
      const response = await config.fetch(url.toString(), { headers });
      if (!response.ok) await throwOnError(response, "find");
      const body = await parseAirtableJson(response, FindResponseSchema, "find");
      if (body.records.length > 1) {
        throw new OperationalError("airtable_group_ambiguous", "Multiple Airtable Products match this group; owner review is required", false);
      }
      if (body.records.length === 0) return null;
      const record = body.records[0]!;
      return {
        recordId: record.id,
        productId: record.fields["Product ID"],
      };
    },

    async createProduct(payload) {
      const response = await config.fetch(baseUrl(config.baseId, config.tableId), {
        method: "POST",
        headers,
        body: JSON.stringify({
          fields: {
            "Product ID": payload.productId,
            "System Group ID": payload.systemGroupId,
            "Upload Date": payload.uploadDate,
            "Inventory Status": "In",
            "Product Images": payload.productImages,
          },
        }),
      });
      if (!response.ok) await throwOnError(response, "create");
      const body = await parseAirtableJson(response, CreateResponseSchema, "create");
      return { recordId: body.id };
    },

    async verifyProduct(recordId, expected) {
      const response = await config.fetch(
        `${baseUrl(config.baseId, config.tableId)}/${recordId}`,
        { headers },
      );
      if (!response.ok) await throwOnError(response, "verify");
      const body = await parseAirtableJson(
        response,
        VerifyResponseSchema,
        "verify",
      );
      return (
        body.fields["Product ID"] === expected.productId &&
        body.fields["System Group ID"] === expected.systemGroupId &&
        body.fields["Upload Date"] === expected.uploadDate &&
        (body.fields["Product Images"]?.length ?? 0) === expected.imageCount &&
        (expected.filenames === undefined || expected.filenames.every((name, index) => body.fields["Product Images"]?.[index]?.filename === name))
      );
    },

    async deleteProduct(recordId) {
      const response = await config.fetch(
        `${baseUrl(config.baseId, config.tableId)}/${recordId}`,
        { method: "DELETE", headers },
      );
      if (!response.ok) await throwOnError(response, "delete");
    },
  };
}

const RecaptureResponseSchema = z.object({
  id: z.string().min(1),
  fields: z.object({
    "System Group ID": z.string(),
    "Upload Date": z.string(),
    "Expected Photo Count": z.number().int().positive().optional(),
    "Recapture Images": z.array(z.object({ filename: z.string(), url: z.string().url() })).optional(),
    "Merge Plan": z.string().optional(),
    "Applied At": z.string().optional(),
    Product: z.array(z.string()).optional(),
  }),
});


export interface AirtableRecapturesClient {
  saveRecapture(payload: Omit<AirtableProductPayload, "productId"> & { productRecordId?: string }): Promise<string>;
}


export function createAirtableRecapturesClient(config: {
  baseId: string;
  tableId: string;
  token: string;
  fetch: Fetcher;
}): AirtableRecapturesClient {
  const url = `https://api.airtable.com/v0/${config.baseId}/${config.tableId}`;
  const headers = {
    Authorization: `Bearer ${config.token}`,
    "content-type": "application/json",
  };

  return {
    async saveRecapture({ systemGroupId, uploadDate, productImages, productRecordId }) {
      const matches = ({ fields }: z.infer<typeof RecaptureResponseSchema>) => {
        const images = fields["Recapture Images"] ?? [];
        return fields["System Group ID"] === systemGroupId
          && fields["Upload Date"] === uploadDate
          && fields["Expected Photo Count"] === productImages.length
          && (productRecordId === undefined || (fields.Product?.length === 1 && fields.Product[0] === productRecordId))
          && images.length === productImages.length
          && images.every((image, index) => image.filename === productImages[index]?.filename);
      };
      const lookup = new URL(url);
      lookup.searchParams.set("filterByFormula", `{System Group ID} = ${JSON.stringify(systemGroupId)}`);
      lookup.searchParams.set("maxRecords", "2");
      const found = await config.fetch(lookup.toString(), { headers });
      if (!found.ok) await throwOnError(found, "recapture_find");
      const existing = await parseAirtableJson(found, z.object({
        records: z.array(RecaptureResponseSchema),
      }), "recapture_find");
      if (existing.records.length > 1) {
        throw new OperationalError("airtable_duplicate_recapture", "More than one row has this recapture ID", false);
      }
      const record = existing.records[0];
      if (record && matches(record)) return record.id;
      if (record && productRecordId !== undefined && record.fields.Product?.length &&
        (record.fields.Product.length !== 1 || record.fields.Product[0] !== productRecordId)) {
        throw new OperationalError("airtable_recapture_link_changed", "The recapture Product link changed", false);
      }
      if (record && (record.fields["Merge Plan"] || record.fields["Applied At"])) {
        throw new OperationalError("airtable_recapture_already_reviewed", "Cannot update a recapture after merge has started", false);
      }

      const saved = await config.fetch(url, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          performUpsert: { fieldsToMergeOn: ["System Group ID"] },
          records: [{
            fields: {
              "System Group ID": systemGroupId,
              "Upload Date": uploadDate,
              "Expected Photo Count": productImages.length,
              "Recapture Images": productImages,
              ...(productRecordId ? { Product: [productRecordId] } : {}),
            },
          }],
        }),
      });
      if (!saved.ok) await throwOnError(saved, "recapture_save");
      const { records: [{ id }] } = await parseAirtableJson(
        saved, z.object({ records: z.tuple([CreateResponseSchema]) }), "recapture_save",
      );
      const response = await config.fetch(`${url}/${id}`, { headers });
      if (!response.ok) await throwOnError(response, "recapture_verify");
      const verified = await parseAirtableJson(response, RecaptureResponseSchema, "recapture_verify");
      if (verified.id !== id || !matches(verified)) {
        throw new OperationalError("airtable_recapture_verification_failed", "Airtable recapture photos are incomplete or out of order", true);
      }
      return id;
    },
  };
}
