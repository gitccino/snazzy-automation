import type { LineClient } from "../line/client";
import type { ImportRunResult, OrphanRange } from "./types";

export interface ImportSummaryInput {
  result: ImportRunResult;
  orphanRange: OrphanRange | null;
  nowThaiText: string;
}

function failureReason(errorCode: string): string {
  if (errorCode === "historical_group_unavailable") return "ไม่พบภาพกลุ่มเดิมในอัลบั้ม กรุณาให้เจ้าของตรวจสอบ";
  if (errorCode === "confirmed_group_membership_changed") return "ภาพในกลุ่มที่ยืนยันแล้วเปลี่ยนไป กรุณาให้เจ้าของตรวจสอบ";
  if (errorCode === "recapture_membership_changed") return "รูปถ่ายใหม่ในกลุ่มเดิมเปลี่ยนไป กรุณาให้เจ้าของตรวจสอบ";
  if (errorCode === "empty_recapture") return "ไม่พบรูปหลังมาร์กเกอร์ถ่ายใหม่ กรุณาเพิ่มรูปแล้วลองอีกครั้ง";
  if (errorCode === "airtable_create_unconfirmed") return "ไม่สามารถยืนยันการสร้างสินค้าใน Airtable กรุณาให้เจ้าของตรวจสอบ";
  if (errorCode === "airtable_rate_limited") return "Airtable จำกัดจำนวนคำขอชั่วคราว";
  if (errorCode === "airtable_verification_failed") return "ข้อมูลหรือภาพสินค้าใน Airtable ยังไม่ครบ";
  if (errorCode === "airtable_cleanup_failed") return "ต้องตรวจสอบข้อมูลที่บันทึกค้างไว้ใน Airtable";
  if (errorCode.startsWith("airtable_")) return "บันทึกหรือตรวจสอบข้อมูลใน Airtable ไม่สำเร็จ";
  return "ระบบนำเข้ารายการนี้ไม่สำเร็จ";
}

export function buildImportSummaryMessage(input: ImportSummaryInput): string {
  const { result, orphanRange, nowThaiText } = input;
  const newFailures = result.failedGroups.filter(failure => failure.errorCode !== "historical_group_unavailable").length;
  const historicalHolds = result.failedGroups.length - newFailures;
  const lines = [
    `นำเข้ารูปภาพ — ${nowThaiText}`,
    result.succeededProductIds.length + (result.succeededRecaptureCount ?? 0) === 0 && result.failedGroups.length === 0 && orphanRange === null
      ? "ไม่มีสินค้าใหม่ให้นำเข้า"
      : `สำเร็จ ${result.succeededProductIds.length + (result.succeededRecaptureCount ?? 0)} รายการ`,
  ];

  if (result.succeededProductIds.length > 0) {
    lines.push(result.succeededProductIds.join(", "));
  }

  if (result.succeededRecaptureCount) lines.push(`บันทึกรูปถ่ายใหม่เพื่อรอจับคู่ ${result.succeededRecaptureCount} รายการ`);

  if (result.failedGroups.length > 0) {
    if (newFailures) lines.push(`ล้มเหลว ${newFailures} รายการ`);
    if (historicalHolds) lines.push(`รายการเดิมรอเจ้าของตรวจสอบ ${historicalHolds} รายการ`);
    for (const failure of result.failedGroups) {
      const productLabel = failure.productId ?? `อ้างอิง ${failure.groupId}`;
      lines.push(`- ${productLabel}: ${failureReason(failure.errorCode)}`);
    }
    if (result.failedGroups.some(failure => !["confirmed_group_membership_changed", "recapture_membership_changed", "airtable_create_unconfirmed", "historical_group_unavailable"].includes(failure.errorCode))) lines.push("รายการที่แก้ไขแล้ว พิมพ์ /upload เพื่อลองใหม่");
  }

  if (result.ignoredGroupCount) {
    lines.push(`ข้ามสินค้าซ้ำ ${result.ignoredGroupCount} รายการ`);
  }

  if (orphanRange !== null) {
    lines.push(
      `พบภาพ ${orphanRange.count} ภาพก่อนมาร์กเกอร์แรก — เพิ่มมาร์กเกอร์ก่อนภาพสินค้า แล้วลอง /upload อีกครั้ง`,
    );
  }

  return lines.join("\n");
}

export function buildImportSummaryCard(input: ImportSummaryInput, publicBaseUrl: string): Record<string, unknown> {
  const { result, orphanRange, nowThaiText } = input;
  const succeededProducts = result.succeededProductIds.length;
  const succeeded = succeededProducts + (result.succeededRecaptureCount ?? 0);
  const failed = result.failedGroups.filter(failure => failure.errorCode !== "historical_group_unavailable").length;
  const historicalHolds = result.failedGroups.length - failed;
  const needsAttention = failed > 0 || historicalHolds > 0 || orphanRange !== null;
  const title = needsAttention
    ? succeeded > 0 ? "นำเข้าสำเร็จบางรายการ" : failed > 0 ? "นำเข้าไม่สำเร็จ" : historicalHolds > 0 ? "มีรายการเดิมรอตรวจสอบ" : "ยังไม่มีสินค้าที่นำเข้าได้"
    : succeededProducts > 0 ? "นำเข้าสินค้าสำเร็จ"
    : result.succeededRecaptureCount ? "บันทึกรูปถ่ายใหม่สำเร็จ" : "ไม่มีสินค้าใหม่ให้นำเข้า";
  const icon = needsAttention ? "alert-v1" : succeeded ? "check-green-v2" : "image-v1";
  const text = (value: string, color = "#2C2C2C", size = "sm") => ({
    type: "text", text: value, color, size, wrap: true,
  });
  const contents: Record<string, unknown>[] = [
    {
      type: "box", layout: "horizontal", spacing: "md", alignItems: "center",
      contents: [
        { type: "image", url: new URL(`/line/icons/${icon}.png`, publicBaseUrl).toString(), size: "40px", aspectRatio: "1:1", flex: 0 },
        {
          type: "box", layout: "vertical", spacing: "none", flex: 1,
          contents: [text("/upload", "#949494", "xs"), { ...text(title, "#2C2C2C", "lg"), weight: "bold" }],
        },
      ],
    },
    { ...text(nowThaiText, "#949494", "xs"), margin: "lg" },
    {
      type: "box", layout: "horizontal", margin: "xl", spacing: "md",
      contents: [
        { type: "box", layout: "vertical", flex: 1, contents: [text("สำเร็จ", "#949494"), { ...text(`${succeeded} รายการ`, succeeded ? "#22A559" : "#949494", "xl"), weight: "bold" }] },
        { type: "box", layout: "vertical", flex: 1, contents: [text("ไม่สำเร็จ", "#949494"), { ...text(`${failed} รายการ`, failed ? "#FA2C37" : "#949494", "xl"), weight: "bold" }] },
      ],
    },
  ];
  if (result.succeededRecaptureCount) contents.push(text(`บันทึกรูปถ่ายใหม่เพื่อรอจับคู่ ${result.succeededRecaptureCount} รายการ`));
  if (result.ignoredGroupCount) {
    contents.push({ ...text(`ข้ามสินค้าซ้ำ ${result.ignoredGroupCount} รายการ`, "#949494"), margin: "lg" });
  }
  if (historicalHolds) contents.push({ ...text(`รายการเดิมรอเจ้าของตรวจสอบ ${historicalHolds} รายการ`, "#949494"), margin: "lg" });
  if (succeededProducts) {
    // ponytail: keep one card compact; paginate if users need full large-run lists in LINE.
    const ids = result.succeededProductIds.slice(0, 40).join(", ");
    contents.push({
      type: "box", layout: "vertical", margin: "xl", spacing: "sm",
      contents: [text("สินค้าที่นำเข้าแล้ว", "#949494"), text(ids + (succeededProducts > 40 ? `\nและอีก ${succeededProducts - 40} รายการ` : ""))],
    });
  }
  if (result.failedGroups.length) {
    contents.push({
      type: "box", layout: "vertical", margin: "xl", spacing: "md",
      contents: [
        { ...text("รายการที่ต้องตรวจสอบ"), weight: "bold" },
        ...result.failedGroups.slice(0, 10).map((failure) => ({
          type: "box", layout: "vertical", spacing: "xs",
          contents: [
            { ...text(failure.productId ?? `อ้างอิง ${failure.groupId}`), weight: "bold" },
            text(failureReason(failure.errorCode), "#949494", "xs"),
          ],
        })),
        ...(result.failedGroups.length > 10 ? [text(`และอีก ${result.failedGroups.length - 10} รายการที่ต้องตรวจสอบ`, "#949494")] : []),
      ],
    });
    if (result.failedGroups.some(failure => !["confirmed_group_membership_changed", "recapture_membership_changed", "airtable_create_unconfirmed", "historical_group_unavailable"].includes(failure.errorCode))) contents.push({ ...text("รายการที่แก้ไขแล้ว พิมพ์ /upload เพื่อลองใหม่", "#949494", "xs"), margin: "xl" });
  }
  if (orphanRange) {
    contents.push({ ...text(`พบภาพ ${orphanRange.count} ภาพก่อนมาร์กเกอร์แรก\nเพิ่มมาร์กเกอร์ก่อนภาพสินค้า แล้วลอง /upload อีกครั้ง`, "#949494", "xs"), margin: "xl" });
  }
  return {
    type: "bubble", size: "mega",
    body: { type: "box", layout: "vertical", paddingAll: "24px", backgroundColor: "#FFFFFF", contents },
  };
}

export async function sendImportSummary(
  line: LineClient,
  groupId: string,
  input: ImportSummaryInput,
  publicBaseUrl: string,
): Promise<void> {
  await line.pushMessage(
    groupId,
    buildImportSummaryMessage(input),
    buildImportSummaryCard(input, publicBaseUrl),
  );
}
