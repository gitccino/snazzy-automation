import { expect, it } from "vitest";
import { messengerOverviewCard } from "../../src/messenger/card";
import type { Overview } from "../../src/messenger/types";
import { delivery } from "./fixtures";
const now = new Date("2026-11-14T04:00:00Z");
function nodes(v: any): any[] { return v && typeof v === "object" ? [v,...Object.values(v).flatMap(nodes)] : []; }
function view(items = [delivery]): Overview {
  return {day:"2026-11-14",page:1,total:items.length,todayTotal:2,done:1,items,groupNames:{C1:"ทีมจัดส่ง"},actions:Object.fromEntries(items.map(d=>[d.id,{quote:d.sourceGroupId==="C1"?`q-${d.id}`:null,complete:d.status==="Pending"?`c-${d.id}`:null}]))};
}
it("renders native timeline day groups with blue today, red past and gray future, two-line metadata and scoped actions",()=>{
  const overview=view([delivery,{...delivery,id:"done",status:"Done"},{...delivery,id:"past",sourceGroupId:"C2",scheduledAt:"2026-11-13T02:00:00Z"},{...delivery,id:"future",sourceGroupId:"C2",scheduledAt:"2026-11-15T02:00:00Z"}]);
  const card=messengerOverviewCard(overview,now), all=nodes(card.contents), json=JSON.stringify(card);
  expect(all).toContainEqual(expect.objectContaining({text:"แมสเซนเจอร์",weight:"bold"}));
  expect(all).toContainEqual(expect.objectContaining({text:"14 พ.ย. (วันนี้)",color:"#2878D0"}));
  expect(all).toContainEqual(expect.objectContaining({text:"13 พ.ย.",color:"#CF3030"}));
  expect(all).toContainEqual(expect.objectContaining({text:"15 พ.ย.",color:"#949494"}));
  expect(all.filter(n=>n.width==="8px"&&n.height==="8px").map(n=>n.backgroundColor)).toEqual(["#2878D0","#CF3030","#949494"]);
  expect(all.filter(n=>n.text==="14 พ.ย. (วันนี้)")).toHaveLength(1);
  expect(all).toContainEqual(expect.objectContaining({text:"เสร็จสิ้น 1/2"}));
  expect(json).toContain("เจ ในกลุ่ม ทีมจัดส่ง");
  expect(json).toContain("เจ ในกลุ่ม กลุ่ม C2");
  expect(all.filter(n=>n.action?.data?.includes("messenger=quote"))).toHaveLength(2);
  expect(all.filter(n=>n.action?.data?.includes("messenger=complete"))).toHaveLength(3);
  expect(all).toContainEqual(expect.objectContaining({text:"เสร็จสิ้น",color:"#178647"}));
  expect(all.filter(n=>n.type==="text").every(n=>n.width===undefined)).toBe(true);
  expect(json).not.toMatch(/เกินกำหนด|ผู้รับผิดชอบ|separator|type.*image|รายการเก่า/);
});
it("repeats a date and today's full count on a page beginning mid-date, with page controls",()=>{
  const overview={...view(),page:2,total:12,todayTotal:9,done:4};
  const card=messengerOverviewCard(overview,now), json=JSON.stringify(card);
  expect(json).toContain("14 พ.ย. (วันนี้)");
  expect(json).toContain('"text":"เสร็จสิ้น 4/9"');
  expect(json).toContain("/mess-overview 1");
  expect(json).toContain("/mess-overview 3");
});
it("renders an empty overview without empty Flex boxes",()=>{
  const card=messengerOverviewCard({...view([]),todayTotal:0,done:0},now);
  expect(JSON.stringify(card)).toContain("ไม่มีรายการแมสเซนเจอร์");
  expect(nodes(card.contents).filter(n=>n.type==="box").every(n=>n.contents.length>0)).toBe(true);
});
it("bounds long metadata and five-row worst-case Flex payload and preserves tap targets",()=>{
  const items=Array.from({length:7},(_,i)=>({...delivery,id:`d${i}`,productId:`A-${Number.MAX_SAFE_INTEGER-i}`,responsibleName:"🛵ยาว".repeat(300),scheduledAt:`202${i<3?6:7}-11-${String(10+i).padStart(2,"0")}T02:00:00Z`}));
  const overview=view(items);overview.groupNames={C1:"ชื่อกลุ่มยาว".repeat(300)};
  const card=messengerOverviewCard(overview,now), all=nodes(card.contents);
  expect(all.filter(n=>n.action?.data?.includes("messenger=complete"))).toHaveLength(5);
  expect(all.filter(n=>n.action?.type==="postback").every(n=>n.height==="40px")).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(card.contents)).length).toBeLessThan(30000);
  expect(all.filter(n=>typeof n.text==="string").every(n=>n.text.length<=100)).toBe(true);
  expect(JSON.stringify(card)).toContain("2026");
  expect(JSON.stringify(card)).not.toContain(overview.groupNames.C1);
  const row = all.find(n => n.layout === "vertical" && n.contents?.[1]?.text?.includes(" ในกลุ่ม "));
  expect(row?.contents[0]).toMatchObject({ layout: "horizontal" });
  expect(row?.contents[1]).toMatchObject({ maxLines: 1, wrap: true });
  expect(row?.contents[1].text).toMatch(/^🛵ยาว.* ในกลุ่ม ชื่อกลุ่มยาว/);
  expect(items[0]!.responsibleName).toBe("🛵ยาว".repeat(300));
});
