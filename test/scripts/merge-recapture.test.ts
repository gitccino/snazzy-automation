import { describe, expect, it } from "vitest";
import { runMergeRecapture } from "../../src/import/merge-recaptures";

describe("recapture merge", () => {
  it.each([["รูปสินค้า", true], ["Product Images", false]])(
    "preserves existing attachments and verifies the merge through %s",
    async (imageField, useMapping) => {
      const existing = { id: "attOriginal", filename: "original.jpg" };
      const added = { id: "attAdded", filename: "recaptured.jpg" };
      const source = { id: "attSource", filename: added.filename, url: "https://example.test/recaptured.jpg" };
      const recaptureFields = {
        "System Group ID": "group-1",
        "Upload Date": "2026-12-16",
        "Expected Photo Count": 1,
        "Recapture Images": [source],
        Product: ["recProduct"],
      };
      let attachments = [existing];
      let appliedAt: string | undefined;
      let mergePlan: string | undefined;
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/v0/appStock/tblRecaptures") {
          expect(url.searchParams.get("filterByFormula")).toBe("{Applied At}=BLANK()");
          return Response.json({ records: [{ id: "recRecapture", fields: recaptureFields }] });
        }
        if (url.pathname === "/v0/appStock/tblRecaptures/recRecapture") {
          if (init?.method === "PATCH") {
            const { fields } = JSON.parse(String(init.body));
            if ("Merge Plan" in fields) mergePlan = fields["Merge Plan"];
            else {
              expect(attachments).toEqual([existing, added]);
              appliedAt = fields["Applied At"];
            }
          }
          return Response.json({
            id: "recRecapture",
            fields: { ...recaptureFields, "Merge Plan": mergePlan, "Applied At": appliedAt },
          });
        }
        expect(url.pathname).toBe("/v0/appStock/tblProducts/recProduct");
        if (init?.method === "PATCH") {
          expect(JSON.parse(String(init.body))).toEqual({
            fields: { [imageField]: [{ id: existing.id }, { url: source.url, filename: source.filename }] },
          });
          attachments = [existing, added];
        }
        return Response.json({ id: "recProduct", fields: { [imageField]: attachments } });
      };
      const summary = await runMergeRecapture({
        env: {
          AIRTABLE_BASE_ID: "appStock",
          AIRTABLE_PRODUCTS_TABLE_ID: "tblProducts",
          AIRTABLE_RECAPTURES_TABLE_ID: "tblRecaptures",
          AIRTABLE_TOKEN: "test-token",
          AIRTABLE_PRODUCT_FIELD_MAP: useMapping ? { "Product Images": imageField } : undefined,
        },
        fetch: fetcher,
        sleep: async () => {},
        now: () => new Date("2026-12-16T13:00:00Z"),
      });
      expect(summary).toMatchObject({ scanned: 1, applied: 1, failed: 0 });
      expect(JSON.parse(mergePlan ?? "")).toMatchObject({ baseline: [existing] });
      expect(appliedAt).toBe("2026-12-16T13:00:00.000Z");
    },
  );
});
