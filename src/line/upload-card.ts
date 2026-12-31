import { externalBrowserUri } from "./external-browser";
import type { SearchCardReply } from "./search-card";

export function uploadStartCard(importRunId: string, publicBaseUrl: string): SearchCardReply {
  return startCard(importRunId, publicBaseUrl, "/upload", "เริ่มการนำเข้าสินค้า");
}

export function manualUploadReadyCard(photoCount: number, batchUrl: string, publicBaseUrl: string, hasMorePhotos: boolean) {
  const title = "รูปพร้อมจัดกลุ่มแล้ว";
  const buttonLabel = "เริ่มจัดกลุ่ม";
  const reminder = "ส่ง /upload อีกครั้งเพื่อจัดกลุ่มรูปชุดถัดไป";
  return {
    type: "flex" as const,
    altText: `${title} (${photoCount} รูป)${hasMorePhotos ? `\n${reminder}` : ""}`,
    contents: {
      type: "bubble", size: "mega",
      body: {
        type: "box", layout: "vertical", paddingAll: "18px", backgroundColor: "#FFFFFF",
        contents: [
          {
            type: "box", layout: "horizontal", spacing: "12px", alignItems: "center",
            contents: [
              { type: "image", url: new URL("/line/icons/cloud-upload-v1.png", publicBaseUrl).href, size: "46px", aspectRatio: "1:1", flex: 0 },
              { type: "box", layout: "vertical", flex: 1, contents: [
                { type: "text", text: title, weight: "bold", color: "#191919", size: "16px", wrap: true },
                { type: "text", text: `ทั้งหมด ${photoCount} รูป`, color: "#71717A", size: "13px", margin: "2px", wrap: true },
              ] },
            ],
          },
          ...(hasMorePhotos ? [
            { type: "text", text: reminder, color: "#71717A", size: "13px", margin: "12px", wrap: true },
          ] : []),
          {
            type: "box", layout: "vertical", margin: "16px", paddingAll: "11px",
            backgroundColor: "#191919", cornerRadius: "11px",
            action: { type: "uri", label: buttonLabel, uri: externalBrowserUri(batchUrl) },
            contents: [{ type: "text", text: buttonLabel, size: "15px", color: "#FFFFFF", weight: "bold", align: "center", wrap: true }],
          },
        ],
      },
    },
  };
}

export function docsStartCard(publicationRunId: string, publicBaseUrl: string, title = "เริ่มสร้างเอกสารแล้ว"): SearchCardReply {
  return startCard(publicationRunId, publicBaseUrl, "/docs", title);
}

function startCard(runId: string, publicBaseUrl: string, command: string, title: string): SearchCardReply {
  return {
    kind: "flex",
    text: `${title}\n${runId}`,
    contents: {
      type: "bubble", size: "mega",
      body: {
        type: "box", layout: "vertical", paddingAll: "24px", backgroundColor: "#FFFFFF",
        contents: [
          {
            type: "box", layout: "horizontal", spacing: "md", alignItems: "center",
            contents: [
              { type: "image", url: new URL(command === "/docs" ? "/line/icons/doc-v1.png" : "/line/icons/image-v1.png", publicBaseUrl).toString(), size: "40px", aspectRatio: "1:1", flex: 0 },
              {
                type: "box", layout: "vertical", spacing: "none", flex: 1,
                contents: [
                  { type: "text", text: command, color: "#949494", size: "xs" },
                  { type: "text", text: title, color: "#2C2C2C", size: "sm", weight: "bold", wrap: true },
                ],
              },
            ],
          },
          { type: "text", text: runId, color: "#949494", size: "xxs", margin: "xl", wrap: true },
        ],
      },
    },
  };
}
