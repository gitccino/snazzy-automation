import type { Overview } from "./types";
import { bangkokDay } from "./parser";
const text = (value: string, muted = false) => ({
  type: "text",
  text: value,
  size: "xs",
  color: muted ? "#949494" : "#2C2C2C",
});
const command = (page: number) => `/mess-overview ${page}`;
const nav = (label: string, page: number) => ({
  type: "button",
  height: "sm",
  style: "link",
  action: { type: "message", label, text: command(page) },
});
const quoteWidth = "52px";
const completeWidth = "64px";
const postback = (
  label: string,
  kind: "complete" | "quote",
  token: string,
) => ({
  type: "box",
  layout: "vertical",
  width: kind === "quote" ? quoteWidth : completeWidth,
  height: "40px",
  cornerRadius: "20px",
  backgroundColor: kind === "quote" ? "#FFFFFF" : "#F0F0F1",
  justifyContent: "center",
  alignItems: "center",
  contents: [
    {
      type: "text",
      text: label,
      size: "12px",
      flex: 0,
      align: "center",
      color: kind === "quote" ? "#535B66" : "#2C2C2C",
    },
  ],
  action: {
    type: "postback",
    label,
    data: new URLSearchParams({ messenger: kind, token }).toString(),
  },
});
const compact = (value: string, max: number) => {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : value;
};
export function messengerOverviewCard(
  overview: Overview,
  now: Date,
): { text: string; contents: Record<string, unknown> } {
  const today = bangkokDay(now.getTime());
  const title = "แมสเซนเจอร์";
  const todayTotal = overview.todayTotal;
  const count = `${todayTotal} รายการ · เสร็จสิ้น ${overview.done}`;
  const items = overview.items.slice(0, 5);
  const showYear = items.some(d =>
    bangkokDay(Date.parse(d.scheduledAt)).slice(0, 4) !== today.slice(0, 4),
  );
  const groups: { day: string; items: typeof items }[] = [];
  for (const d of items) {
    const day = bangkokDay(Date.parse(d.scheduledAt));
    if (groups.at(-1)?.day !== day) groups.push({ day, items: [] });
    groups.at(-1)!.items.push(d);
  }
  const timeline = groups.map((group, index) => {
    const color = group.day === today
      ? "#2878D0" : group.day < today ? "#CF3030" : "#949494";
    const date = new Date(group.day + "T00:00:00+07:00");
    const label = new Intl.DateTimeFormat("th-TH-u-ca-gregory", {
      timeZone: "Asia/Bangkok",
      day: "numeric",
      month: "short",
      ...(showYear ? { year: "numeric" } : {}),
    }).format(date) + (group.day === today ? " (วันนี้)" : "");
    const rows = group.items.map(d => {
      const time = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).format(new Date(d.scheduledAt));
      const tokens = overview.actions[d.id];
      const actions = [
        ...(tokens?.quote ? [postback("อ้างอิง", "quote", tokens.quote)] : []),
        ...(d.status === "Done"
          ? [{
              type: "box", layout: "vertical", width: completeWidth, flex: 0,
              height: "40px", justifyContent: "center",
              contents: [{
                ...text("เสร็จสิ้น"),
                size: "12px", color: "#178647", align: "center",
              }],
            }]
          : tokens?.complete ? [postback("เสร็จสิ้น", "complete", tokens.complete)] : []),
      ];
      const groupName = overview.groupNames?.[d.sourceGroupId] ?? `กลุ่ม ${d.sourceGroupId}`;
      return {
        type: "box",
        layout: "vertical",
        margin: "sm",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            alignItems: "center",
            spacing: "sm",
            contents: [
              {
                type: "text", size: "13px", color: "#2C2C2C", wrap: false, flex: 1,
                contents: [
                  { type: "span", text: time + "  " },
                  { type: "span", text: d.productId, weight: "bold" },
                ],
              },
              ...(actions.length ? [{
                type: "box", layout: "horizontal", flex: 0,
                width: actions.length === 2 ? "120px" : tokens?.quote ? quoteWidth : completeWidth,
                spacing: "4px", contents: actions,
              }] : []),
            ],
          },
          {
            ...text(`${compact(d.responsibleName, 12)} ในกลุ่ม ${compact(groupName, 24)}`, true),
            wrap: true,
            maxLines: 1,
          },
        ],
      };
    });
    return {
      type: "box", layout: "horizontal", spacing: "md",
      contents: [
        {
          type: "box", layout: "vertical", width: "8px", flex: 0, alignItems: "center",
          contents: [
            {
              type: "box", layout: "vertical", width: "2px", height: "4px",
              backgroundColor: index === 0 ? "#FFFFFF" : color,
              contents: [{ type: "filler" }],
            },
            {
              type: "box", layout: "vertical", width: "8px", height: "8px",
              cornerRadius: "4px", backgroundColor: color,
              contents: [{ type: "filler" }],
            },
            {
              type: "box", layout: "vertical", width: "2px", flex: 1,
              backgroundColor: index === groups.length - 1 ? "#FFFFFF" : color,
              contents: [{ type: "filler" }],
            },
          ],
        },
        {
          type: "box", layout: "vertical", flex: 1, paddingBottom: "md",
          contents: [
            {
              type: "box", layout: "horizontal", alignItems: "center",
              contents: [
                { ...text(label), color, weight: "bold", flex: 1 },
                ...(group.day === today
                  ? [{ ...text(`เสร็จสิ้น ${overview.done}/${todayTotal}`, true), flex: 0 }] : []),
              ],
            },
            ...rows,
          ],
        },
      ],
    };
  });
  const pages = Math.max(1, Math.ceil(overview.total / 5));
  const navigation = [
    ...(overview.page > 1 ? [nav("← ก่อนหน้า", overview.page - 1)] : []),
    ...(overview.page < pages ? [nav("ถัดไป →", overview.page + 1)] : []),
  ];
  return {
    text: `${title} · ${count}`,
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box", layout: "vertical", paddingAll: "18px",
        backgroundColor: "#FFFFFF", cornerRadius: "16px",
        contents: [
          { type: "text", text: title, size: "lg", weight: "bold", color: "#2C2C2C" },
          ...(timeline.length
            ? [{ type: "box", layout: "vertical", margin: "lg", contents: timeline }]
            : [{ ...text("ไม่มีรายการแมสเซนเจอร์", true), margin: "lg", wrap: true }]),
          ...(navigation.length
            ? [{ type: "box", layout: "horizontal", contents: navigation }] : []),
        ],
      },
    },
  };
}
