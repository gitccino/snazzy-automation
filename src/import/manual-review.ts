import { z } from "zod";
import type { Env, Fetcher } from "../env";
import { productFieldFetch } from "../shared/product-field-map";
import { groupManualStarts, manualStartsSchema, type ManualGroup, type ManualMatch, type ManualStart } from "./manual-types";
import { manualContext, type ManualBatch } from "./manual-batch";

const matchesSchema = z.object({
  offset: z.string().min(1).optional(),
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

type ProductRecord = z.infer<typeof matchesSchema>["records"][number];

const fields = ["Product ID", "Brand Name", "Model Name", "Product Images"];
const codesPerChunk = 20;
const pageSize = 100;
const pagesPerChunk = 4;
const requestBudget = 32;
const requestTimeoutMs = 5_000;
const requestSpacingMs = 250;
const firstPageUrlLimit = 14_000;
const hardUrlLimit = 15_000;
const splitChunk = Symbol("split_review_chunk");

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

function productName(record: ProductRecord) {
  return [record.fields["Brand Name"], record.fields["Model Name"]].filter(Boolean).join(" ");
}

async function readChunk(
  fetchPage: Fetcher,
  productsUrl: URL,
  codes: string[],
  token: string,
  knownIdentities: Map<string, string>,
) {
  const candidates = new Map<string, ProductRecord[]>(codes.map(code => [code, []]));
  const identities = new Map<string, string>();
  const offsets = new Set<string>();
  const singleton = codes.length === 1;
  const terms = codes.map(code => `{Product ID} = ${JSON.stringify(code)}`);
  const url = new URL(productsUrl);
  url.searchParams.set("filterByFormula", singleton ? terms[0]! : `OR(${terms.join(",")})`);
  url.searchParams.set(singleton ? "maxRecords" : "pageSize", String(singleton ? 2 : pageSize));
  for (const field of fields) url.searchParams.append("fields[]", field);

  for (let page = 0; page < pagesPerChunk; page++) {
    const response = await fetchPage(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("lookup_failed");
    }
    const { records, offset } = matchesSchema.parse(await response.json());
    if (!singleton && records.length > pageSize) throw new Error("invalid_review_page_size");
    for (const record of records) {
      const code = record.fields["Product ID"];
      const bucket = candidates.get(code.trim().toUpperCase());
      const identity = JSON.stringify([code, productName(record)]);
      const previous = identities.get(record.id) ?? knownIdentities.get(record.id);
      if (!bucket || (previous !== undefined && previous !== identity)) throw new Error("invalid_review_record");
      identities.set(record.id, identity);
      bucket.push(record);
    }
    if (singleton || offset === undefined) {
      for (const [id, identity] of identities) knownIdentities.set(id, identity);
      return { candidates, singletonContinues: singleton && offset !== undefined };
    }
    if (offsets.has(offset)) throw new Error("repeated_review_offset");
    offsets.add(offset);
    url.searchParams.set("offset", offset);
  }
  throw new Error("review_page_limit");
}

export async function resolveManualTargets(
  env: Pick<Env, "AIRTABLE_TOKEN">,
  batch: ManualBatch,
  groups: ManualGroup[],
  fetcher: Fetcher = fetch,
) {
  const config = manualContext(batch).settings.config;
  const eligible = new Map<string, ManualGroup[]>();
  for (const group of groups) {
    if (group.error || group.start.action !== "recapture") continue;
    const code = group.start.code.trim().toUpperCase();
    if (!code) { group.error = "code_missing"; continue; }
    if (!/^A-[1-9]\d*$/.test(code)) { group.error = "code_invalid"; continue; }
    if (!batch.recaptures_table_id || batch.recaptures_table_id === config.airtableProductsTableId) {
      group.error = "recapture_unavailable";
      continue;
    }
    const occurrences = eligible.get(code);
    if (occurrences) occurrences.push(group);
    else eligible.set(code, [group]);
  }
  if (!eligible.size) return groups;

  let stopped = false;
  let requests = 0;
  let lastStart = -Infinity;
  const productsUrl = new URL(`https://api.airtable.com/v0/${config.airtableBaseId}/${config.airtableProductsTableId}`);
  const fetchPage = productFieldFetch(async (input, init) => {
    const url = new URL(String(input));
    const initialBatchPage = url.searchParams.has("pageSize") && !url.searchParams.has("offset");
    if (initialBatchPage && url.href.length > firstPageUrlLimit) throw splitChunk;
    if (url.href.length > hardUrlLimit) throw new Error("review_url_limit");
    if (requests >= requestBudget) {
      stopped = true;
      throw new Error("review_request_limit");
    }
    const wait = lastStart + requestSpacingMs - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastStart = Date.now();
    requests++;
    const signal = AbortSignal.timeout(requestTimeoutMs);
    try {
      const response = await fetcher(input, { ...init, signal });
      if (response.status === 429 || response.status >= 500) stopped = true;
      return response;
    } catch (error) {
      if (!signal.aborted) stopped = true;
      throw error;
    }
  }, config);

  const knownIdentities = new Map<string, string>();
  async function resolveChunk(codes: string[]): Promise<void> {
    if (!stopped) {
      try {
        const { candidates, singletonContinues } = await readChunk(fetchPage, productsUrl, codes, env.AIRTABLE_TOKEN, knownIdentities);
        for (const [code, records] of candidates) {
          const record = records[0];
          let result: { match: ManualMatch } | { error: string };
          if (singletonContinues || records.length > 1) {
            result = { error: "code_ambiguous" };
          } else if (!record || record.fields["Product ID"] !== code) {
            result = { error: "code_unknown" };
          } else {
            result = {
              match: {
                recordId: record.id,
                code,
                name: productName(record),
                image: airtableImage(record.fields["Product Images"]?.[0]?.url),
              },
            };
          }
          for (const group of eligible.get(code)!) Object.assign(group, result);
        }
        return;
      } catch (error) {
        if (error === splitChunk) {
          const middle = Math.floor(codes.length / 2);
          await resolveChunk(codes.slice(0, middle));
          await resolveChunk(codes.slice(middle));
          return;
        }
      }
    }
    for (const code of codes) {
      for (const group of eligible.get(code)!) group.error = "lookup_unavailable";
    }
  }

  const codes = [...eligible.keys()];
  for (let index = 0; index < codes.length; index += codesPerChunk) {
    await resolveChunk(codes.slice(index, index + codesPerChunk));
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
