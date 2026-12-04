import { pathToFileURL } from "node:url";
import { runMergeRecapture } from "../src/import/merge-recaptures";

export { runMergeRecapture } from "../src/import/merge-recaptures";

async function main(): Promise<void> {
  const summary = await runMergeRecapture({
    env: {
      AIRTABLE_BASE_ID: process.env.AIRTABLE_BASE_ID ?? "",
      AIRTABLE_TOKEN: process.env.AIRTABLE_TOKEN ?? "",
      AIRTABLE_PRODUCTS_TABLE_ID: process.env.AIRTABLE_PRODUCTS_TABLE_ID ?? "",
      AIRTABLE_RECAPTURES_TABLE_ID: process.env.AIRTABLE_RECAPTURES_TABLE_ID ?? "",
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
