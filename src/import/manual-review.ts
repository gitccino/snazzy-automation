import { z } from "zod";
import type { Env, Fetcher } from "../env";
import { productFieldFetch } from "../shared/product-field-map";
import { groupManualStarts, manualStartsSchema, type ManualGroup, type ManualMatch, type ManualStart } from "./manual-types";
import { manualContext, type ManualBatch } from "./manual-batch";

const matchesSchema = z.object({
  offset: z.string().optional(),
  records: z.array(z.object({
    id: z.string().min(1),
    fields: z.object({
      "Product ID": z.string(),
      "Brand Name": z.string().optional(),
      "Model Name": z.string().optional(),
      "Product Images": z.array(z.object({ url: z.string().optional() })).optional(),
    }),
  })),
});

function airtableImage(url: string | undefined) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname.endsWith(".airtableusercontent.com") ? parsed.href : null;
  } catch {
    return null;
  }
}

export function reviewManualGroups(
  env: Pick<Env, "AIRTABLE_TOKEN">,
  batch: ManualBatch,
  starts: ManualStart[],
  count: number,
  fetcher: Fetcher = fetch,
): Promise<ManualGroup[]> {
  return resolveManualTargets(env, batch, groupManualStarts(starts, count), fetcher);
}

export async function resolveManualTargets(
  env: Pick<Env, "AIRTABLE_TOKEN">,
  batch: ManualBatch,
  groups: ManualGroup[],
  fetcher: Fetcher = fetch,
) {
  const config = manualContext(batch).settings.config;
  const mappedFetch = productFieldFetch(fetcher, config);
  const matches = new Map<string, { match: ManualMatch } | { error: string }>();
  for (const group of groups) {
    if (group.error || group.start.action !== "recapture") continue;
    const code = group.start.code.trim().toUpperCase();
    if (!code) { group.error = "code_missing"; continue; }
    if (!/^A-[1-9]\d*$/.test(code)) { group.error = "code_invalid"; continue; }
    if (!batch.recaptures_table_id || batch.recaptures_table_id === config.airtableProductsTableId) {
      group.error = "recapture_unavailable";
      continue;
    }
    let result = matches.get(code);
    if (!result) {
      try {
        const url = new URL(`https://api.airtable.com/v0/${config.airtableBaseId}/${config.airtableProductsTableId}`);
        url.searchParams.set("filterByFormula", `{Product ID} = ${JSON.stringify(code)}`);
        url.searchParams.set("maxRecords", "2");
        for (const field of ["Product ID", "Brand Name", "Model Name", "Product Images"]) url.searchParams.append("fields[]", field);
        const response = await mappedFetch(url, { headers: { Authorization: `Bearer ${env.AIRTABLE_TOKEN}` } });
        if (!response.ok) throw new Error("lookup_failed");
        const { records, offset } = matchesSchema.parse(await response.json());
        const record = records[0];
        if (records.length > 1 || offset) result = { error: "code_ambiguous" };
        else if (!record || record.fields["Product ID"] !== code) result = { error: "code_unknown" };
        else result = {
          match: {
            recordId: record.id,
            code,
            name: [record.fields["Brand Name"], record.fields["Model Name"]].filter(Boolean).join(" "),
            image: airtableImage(record.fields["Product Images"]?.[0]?.url),
          },
        };
      } catch {
        result = { error: "lookup_unavailable" };
      }
      matches.set(code, result);
    }
    if ("error" in result) group.error = result.error;
    else group.match = result.match;
  }
  return groups;
}

export function savedManualStarts(batch: ManualBatch) {
  return manualStartsSchema.parse(JSON.parse(batch.starts_json));
}

export function savedManualReview(batch: ManualBatch): ManualGroup[] | null {
  return batch.review_json ? JSON.parse(batch.review_json) as ManualGroup[] : null;
}

export function canApplyManualReview(groups: ManualGroup[] | null): groups is ManualGroup[] {
  return Boolean(groups?.length && groups.every(group =>
    !group.error && (group.start.action !== "recapture" || group.match)));
}

export function sameManualTarget(before: ManualGroup, current: ManualGroup) {
  if (!before.match) return true;
  return current.match?.recordId === before.match.recordId && current.match.code === before.match.code &&
    current.match.name === before.match.name;
}
