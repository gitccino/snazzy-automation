import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import { markerPayloads } from "../src/import/marker";

export interface GenerateMarkerOptions {
  outPath: string;
  kind?: keyof typeof markerPayloads;
}

export async function generateMarkerSvg({ outPath, kind = "product_start" }: GenerateMarkerOptions): Promise<void> {
  const payload = markerPayloads[kind];
  const qrSvg = await QRCode.toString(payload, {
    type: "svg",
    margin: 2,
    width: 600,
  });

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="700" height="760" viewBox="0 0 700 760">
  <rect width="700" height="760" fill="#ffffff" />
  <g transform="translate(50,40)">${qrSvg}</g>
  <text x="350" y="720" font-family="sans-serif" font-size="24" text-anchor="middle">${payload}</text>
</svg>`;

  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, svg, "utf-8");
}

async function main() {
  const args = process.argv.slice(2);
  const kindIndex = args.indexOf("--kind");
  const selected = kindIndex < 0 ? "product" : args[kindIndex + 1];
  if (selected !== "product" && selected !== "ignore" && selected !== "recapture") {
    throw new Error("Use --kind product, --kind ignore, or --kind recapture");
  }
  const kind = `${selected}_start` as const;
  const defaultOut = selected === "product" ? "docs/runbooks/marker-card.svg" : `docs/runbooks/${selected}-marker-card.svg`;
  const outIndex = args.indexOf("--out");
  const outPath = outIndex >= 0 ? args[outIndex + 1] : defaultOut;
  if (!outPath || outPath.startsWith("--")) throw new Error("Use --out followed by an output path");
  await generateMarkerSvg({ outPath, kind });
  console.log(`wrote ${outPath}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
