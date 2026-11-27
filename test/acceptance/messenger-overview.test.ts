import { afterEach, expect, it, vi } from "vitest";
import { handleLineRoute } from "../../src/routes/line";
import { LineCommandWorkflow } from "../../src/line/command-workflow";
import { initializeSettings } from "../../src/db/settings-repository";
import { createTestEnv, testEnv } from "../helpers/env";
import { delivery, record } from "../messenger/fixtures";
import type { Env } from "../../src/env";
import type { Delivery } from "../../src/messenger/types";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
it.each(["/book", "/tipwan", "/mess-overview"])("%s shares allowed groups across Bangkok dates through the signed route and workflow", async command => {
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(new Date("2026-11-13T17:30:00Z")); // Already Nov 14 in Bangkok.
  const env = {...testEnv(), ...createTestEnv(), CONFIGURATION_MODE:"d1",PUBLIC_BASE_URL:"https://worker.example",LINE_CHANNEL_SECRET:"secret"} as Env;
  await env.DB.prepare("DELETE FROM app_settings").run();
  await initializeSettings(env.DB, {
    ICLOUD_ALBUMS:[],AIRTABLE_MESSENGER_DELIVERIES_TABLE_ID:"tblMess",MESSENGER_COMPLETION_USER_IDS:[],
    AIRTABLE_BASE_ID:"appTest",AIRTABLE_PRODUCTS_TABLE_ID:"tblProducts",AIRTABLE_PUBLICATION_RUNS_TABLE_ID:"tblRuns",
    GOOGLE_DRIVE_FOLDER_ID:"folder",GOOGLE_TEMPLATE_DOC_ID:"template",LINE_ALLOWED_GROUP_IDS:["C1","C2"],
    SOLDOUT_CONFIRMATION_ENABLED:true,FIRST_IMPORT_CUTOFF_DATE:null,IMPORT_RETRY_LIMIT:0,PUBLICATION_RETRY_LIMIT:0,
    AI_CAPTIONS_ENABLED:false,CLAUDE_MODEL:"claude-opus-5",PRODUCT_ID_INITIAL_NUMBER:1,CLAUDE_REQUEST_INPUT_TOKEN_LIMIT:100,
    MONTHLY_BUDGET_THB:1000,USD_TO_THB_RATE:36,CLAUDE_INPUT_PRICE_USD_PER_MTOK:5,CLAUDE_OUTPUT_PRICE_USD_PER_MTOK:25,R2_PRICE_USD_PER_GB_MONTH:0.015,
  }, new Date().toISOString());
  const row = (id:number, scheduledAt:string, group:string, status:Delivery["status"]="Pending"):Delivery=>({...delivery,id:`overview-${id}`,recordId:`rec-${id}`,productId:`A-${id}`,scheduledAt,sourceGroupId:group,status});
  const records = [row(1,"2026-11-13T18:00:00Z","C1"),row(2,"2026-11-13T19:00:00Z","C2","Done"),row(3,"2026-11-12T02:00:00Z","C2"),row(4,"2026-11-15T02:00:00Z","C2"),row(5,"2026-11-13T18:00:00Z","removed"),row(6,"2026-11-12T02:00:00Z","C1","Done"),row(7,"2026-11-15T02:00:00Z","C1","Done")];
  const queue:any[]=[],sends:any[]=[],formulas:string[]=[],summaries:string[]=[];
  env.LINE_COMMAND_WORKFLOW={createBatch:async(batch:any[])=>{queue.push(...batch);return [];}} as any;
  vi.spyOn(globalThis,"fetch").mockImplementation(async(raw,init)=>{
    const url=new URL(String(raw));
    if(url.hostname==="api.airtable.com") {
      const formula=url.searchParams.get("filterByFormula")!;formulas.push(formula);
      const groups=[...formula.matchAll(/\{Source Group ID\}='([^']+)'/g)].map(m=>m[1]);
      const start=Date.parse(/DATETIME_PARSE\('([^']+)'\)/.exec(formula)![1]!);
      const found=records.filter(d=>groups.includes(d.sourceGroupId) && ((Date.parse(d.scheduledAt)>=start && Date.parse(d.scheduledAt)<start+86400000) || (formula.includes("{Status}='Pending'") && d.status==="Pending")));
      return Response.json(url.searchParams.has("offset")?{records:found.slice(2).map(record)}:{records:found.slice(0,2).map(record),offset:"next"});
    }
    if(url.pathname.endsWith("/summary")) {summaries.push(url.pathname);return Response.json({groupName:url.pathname.includes("C1")?"ทีมหนึ่ง":"ทีมสอง"});}
    if(url.pathname.endsWith("/message/reply")) {sends.push(JSON.parse(String(init?.body)));return Response.json({});}
    throw Error("Unexpected provider call");
  });
  async function send(groupId:string) {
    const event={type:"message",webhookEventId:crypto.randomUUID(),replyToken:crypto.randomUUID(),timestamp:Date.now(),source:{type:"group",groupId,userId:"staff"},message:{type:"text",id:crypto.randomUUID(),text:command}};
    const body=JSON.stringify({events:[event]});
    const key=await crypto.subtle.importKey("raw",new TextEncoder().encode("secret"),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const signature=btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(body)))));
    const response=await handleLineRoute(new Request("https://worker/line/webhook",{method:"POST",headers:{"x-line-signature":signature},body}),env,{waitUntil(){}} as any);
    expect(response.status).toBe(200);
    while(queue.length) {
      const item=queue.shift();
      await LineCommandWorkflow.prototype.run.call({env} as any,{payload:item.params,instanceId:item.id} as any,{do:async(_name:string,a:any,b?:any)=>(b??a)(),sleep:async()=>{}} as any);
    }
  }
  await send("C1");
  const message=sends.at(-1).messages[0], json=JSON.stringify(message);
  expect(message.type).toBe("flex");
  for(const id of [1,2,3,4])expect(json).toContain(`"text":"A-${id}"`);
  for(const id of [5,6,7])expect(json).not.toContain(`"text":"A-${id}"`);
  expect(json).toContain('"text":"เสร็จสิ้น 1/2"');
  expect(json.match(/messenger=quote/g)).toHaveLength(1);
  expect(json.match(/messenger=complete/g)).toHaveLength(3);
  expect(json).not.toContain("private-quote");
  expect(json).toContain("ทีมหนึ่ง");expect(json).toContain("ทีมสอง");
  expect(summaries).toHaveLength(2);
  expect(formulas[0]).toContain("2026-11-14T00:00:00+07:00");
  const before=sends.length;await send("removed");expect(sends).toHaveLength(before);
});
