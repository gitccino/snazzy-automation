import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { runMergeRecapture } from "../src/import/merge-recaptures";
import { productFieldMapSchema } from "../src/shared/product-field-map";

export { runMergeRecapture } from "../src/import/merge-recaptures";

const settingsExportSchema = z.object({
  schemaVersion: z.literal(1),
  settings: z.object({
    AIRTABLE_BASE_ID: z.string().trim().min(1),
    AIRTABLE_PRODUCTS_TABLE_ID: z.string().trim().min(1),
    AIRTABLE_PRODUCT_FIELD_MAP: productFieldMapSchema.optional(),
  }),
});

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { settings: { type: "string" } } });
  const baseId = process.env.AIRTABLE_BASE_ID?.trim();
  const productsTableId = process.env.AIRTABLE_PRODUCTS_TABLE_ID?.trim();
  let savedSettings: z.infer<typeof settingsExportSchema>["settings"] | undefined;
  if (values.settings !== undefined) {
    const exported = settingsExportSchema.safeParse(JSON.parse(await readFile(values.settings, "utf8")));
    if (!exported.success) throw new Error("Provide a valid Settings export with --settings");
    savedSettings = exported.data.settings;
    if ((baseId && baseId !== savedSettings.AIRTABLE_BASE_ID) ||
        (productsTableId && productsTableId !== savedSettings.AIRTABLE_PRODUCTS_TABLE_ID)) {
      throw new Error("Airtable base or Products table differs from the Settings export");
    }
  }
  const summary = await runMergeRecapture({
    env: {
      AIRTABLE_BASE_ID: savedSettings?.AIRTABLE_BASE_ID ?? baseId ?? "",
      AIRTABLE_TOKEN: process.env.AIRTABLE_TOKEN ?? "",
      AIRTABLE_PRODUCTS_TABLE_ID: savedSettings?.AIRTABLE_PRODUCTS_TABLE_ID ?? productsTableId ?? "",
      AIRTABLE_RECAPTURES_TABLE_ID: process.env.AIRTABLE_RECAPTURES_TABLE_ID ?? "",
      AIRTABLE_PRODUCT_FIELD_MAP: savedSettings?.AIRTABLE_PRODUCT_FIELD_MAP,
    },
    log: (message) => console.log(message),
  });
  console.log(JSON.stringify(summary));
  if (summary.failed > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
