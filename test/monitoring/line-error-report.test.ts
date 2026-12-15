import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditLog } from "../../src/db/audit";
import { createLineCommandErrorRepository } from "../../src/db/line-command-error-repository";
import { createLineRepository } from "../../src/db/line-repository";
import type { Env } from "../../src/env";
import { prepareLineReply, processLineEvents, type WebhookDeps } from "../../src/line/webhook";
import {
  aggregateLineCommandErrors,
  DAILY_LINE_ERROR_REPORT_CRON,
  formatDailyLineErrorReportMessages,
  runDailyLineErrorReport,
} from "../../src/monitoring/line-error-report";
import { routeRequest } from "../../src/router";
import { handleScheduled } from "../../src/scheduled";
import { OperationalError } from "../../src/shared/errors";
import { createTestEnv, testEnv } from "../helpers/env";

const bindings = env as unknown as Env;

function makeClock(iso: string) {
  return { now: () => new Date(iso) };
}

function makeDeps(overrides: Partial<WebhookDeps> = {}): WebhookDeps {
  const clock = overrides.clock ?? makeClock("2026-12-15T05:00:00.000Z");
  const ids = { next: () => crypto.randomUUID() };
  return {
    mutation: {
      recoverToken: vi.fn(async () => ({ status: "ready" as const })),
      recoverProduct: vi.fn(async () => ({ status: "ready" as const })),
    } as never,
    allowedGroupIds: ["C11111111111111111111111111111111"],
    confirmationEnabled: true,
    publicBaseUrl: "https://example.com",
    line: {
      sendReplyMessages: vi.fn(async () => ({ requestId: "req-1" })),
      pushMessage: vi.fn(async () => {}),
      replyFlex: vi.fn(async () => {}),
      replyQuotedText: vi.fn(async () => {}),
      replyText: vi.fn(async () => {}),
      replyButtons: vi.fn(async () => {}),
      getGroupMemberProfile: vi.fn(async (_g, u) => ({ userId: u, displayName: "Staff" })),
    },
    repo: createLineRepository(bindings.DB, ids, clock),
    errorRepo: createLineCommandErrorRepository(bindings.DB, clock),
    audit: createAuditLog(bindings.DB, ids, clock),
    inventory: {
      findByProductId: vi.fn(async () => null),
      findByRecordId: vi.fn(async () => null),
      listByUploadDate: vi.fn(async () => []),
      updateSaleValues: vi.fn(async () => {}),
    } as never,
    clock,
    ids,
    triggerUpload: vi.fn(async () => ({ status: "started" as const, importRunId: "imp-1" })),
    triggerDocs: vi.fn(async () => ({ status: "started" as const, publicationRunId: "pub-1" })),
    ...overrides,
  };
}

beforeEach(async () => {
  await bindings.DB.prepare("DELETE FROM line_command_errors").run();
});

describe("LINE command error recording", () => {
  it("records user input parse errors without changing normal LINE replies", async () => {
    const clock = makeClock("2026-12-15T03:15:00.000Z"); // 10:15 Bangkok
    const deps = makeDeps({ clock });

    const reply = await prepareLineReply(
      {
        type: "message",
        webhookEventId: "evt-soldout-missing-price",
        replyToken: "rt-1",
        timestamp: Date.parse("2026-12-15T03:15:00.000Z"),
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U111" },
        message: { type: "text", id: "m-1", text: "/soldout A-1234" },
      },
      deps,
    );

    expect(reply).toEqual({ kind: "text", text: "⚠️ ไม่พบราคาขาย" });

    const records = await deps.errorRepo!.listByBangkokDate("2026-12-15");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      eventId: "evt-soldout-missing-price",
      bangkokDate: "2026-12-15",
      groupId: "C11111111111111111111111111111111",
      userId: "U111",
      eventType: "message",
      commandName: "/soldout",
      rawInput: "/soldout A-1234",
      errorScope: "user_input",
      errorCategory: "missing_price",
      errorMessage: "⚠️ ไม่พบราคาขาย",
    });
  });

  it("records business/state errors (e.g. product not found, expired postback) with actor displayName", async () => {
    const clock = makeClock("2026-12-15T03:30:00.000Z");
    const deps = makeDeps({ clock });

    const notFoundReply = await prepareLineReply(
      {
        type: "message",
        webhookEventId: "evt-search-not-found",
        replyToken: "rt-nf",
        timestamp: Date.parse("2026-12-15T03:30:00.000Z"),
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U111" },
        message: { type: "text", id: "m-nf", text: "/search A-99999" },
      },
      deps,
    );
    expect(notFoundReply).toEqual({ kind: "text", text: "⚠️ ไม่พบสินค้า A-99999" });

    const expiredPostbackReply = await prepareLineReply(
      {
        type: "postback",
        webhookEventId: "evt-pb-expired",
        replyToken: "rt-exp",
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U111" },
        postback: { data: "action=soldout&decision=approve&token=missing-tok" },
      },
      deps,
    );
    expect(expiredPostbackReply).toEqual({ kind: "text", text: "⚠️ คำยืนยันหมดอายุหรือถูกใช้แล้ว" });

    const records = await deps.errorRepo!.listByBangkokDate("2026-12-15");
    expect(records).toHaveLength(2);
    expect(records.find((r) => r.eventId === "evt-search-not-found")).toMatchObject({
      eventId: "evt-search-not-found",
      commandName: "/search",
      errorScope: "business",
      errorCategory: "product_not_found",
      rawInput: "/search A-99999",
    });
    expect(records.find((r) => r.eventId === "evt-pb-expired")).toMatchObject({
      eventId: "evt-pb-expired",
      commandName: "postback:soldout",
      errorScope: "business",
      errorCategory: "confirmation_expired",
      userDisplayName: "Staff",
    });
  });

  it("records mistyped slash commands as unknown_command while returning null, and ignores normal chat", async () => {
    const clock = makeClock("2026-12-15T04:00:00.000Z");
    const deps = makeDeps({ clock });

    const typoReply = await prepareLineReply(
      {
        type: "message",
        webhookEventId: "evt-typo-1",
        replyToken: "rt-2",
        timestamp: Date.parse("2026-12-15T04:00:00.000Z"),
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U222" },
        message: { type: "text", id: "m-2", text: "/soldot A-1234 ราคา 5000 บาท" },
      },
      deps,
    );
    expect(typoReply).toBeNull();

    const chatReply = await prepareLineReply(
      {
        type: "message",
        webhookEventId: "evt-chat-1",
        replyToken: "rt-3",
        timestamp: Date.parse("2026-12-15T04:01:00.000Z"),
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U222" },
        message: { type: "text", id: "m-3", text: "สวัสดีครับวันนี้ส่งของกี่โมง" },
      },
      deps,
    );
    expect(chatReply).toBeNull();

    const records = await deps.errorRepo!.listByBangkokDate("2026-12-15");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      commandName: "/soldot",
      errorScope: "user_input",
      errorCategory: "unknown_command",
    });
  });

  it("records postback errors and runtime failures in D1", async () => {
    const clock = makeClock("2026-12-15T06:30:00.000Z");
    const deps = makeDeps({
      clock,
      inventory: {
        findByProductId: vi.fn(async () => {
          throw new OperationalError("airtable_request_failed", "Airtable returned 503", true);
        }),
      } as never,
    });

    const invalidPostbackReply = await prepareLineReply(
      {
        type: "postback",
        webhookEventId: "evt-pb-invalid",
        replyToken: "rt-pb-1",
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U333" },
        postback: { data: "action=soldout&bad=1" },
      },
      deps,
    );
    expect(invalidPostbackReply).toEqual({ kind: "text", text: "คำยืนยันไม่ถูกต้อง" });

    await expect(
      processLineEvents(
        [
          {
            type: "message",
            webhookEventId: "evt-search-503",
            replyToken: "rt-search-1",
            timestamp: Date.parse("2026-12-15T06:35:00.000Z"),
            source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U333" },
            message: { type: "text", id: "m-search", text: "/search A-999" },
          },
        ],
        deps,
      ),
    ).rejects.toThrow("Airtable returned 503");

    const records = await deps.errorRepo!.listByBangkokDate("2026-12-15");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      eventId: "evt-pb-invalid",
      eventType: "postback",
      commandName: "postback:soldout",
      errorScope: "user_input",
      errorCategory: "invalid_postback",
    });
    expect(records[1]).toMatchObject({
      eventId: "evt-search-503",
      eventType: "message",
      commandName: "/search",
      errorScope: "system",
      errorCategory: "airtable_request_failed",
      errorMessage: "Airtable returned 503",
    });
  });

  it("never blocks normal replies when error persistence fails", async () => {
    const failingRepo = {
      record: vi.fn(async () => {
        throw new Error("D1 unavailable");
      }),
      listByBangkokDate: vi.fn(async () => []),
      pruneOlderThan: vi.fn(async () => 0),
    };
    const deps = makeDeps({ errorRepo: failingRepo });

    const reply = await prepareLineReply(
      {
        type: "message",
        webhookEventId: "evt-db-fail",
        replyToken: "rt-db",
        timestamp: Date.parse("2026-12-15T07:00:00.000Z"),
        source: { type: "group", groupId: "C11111111111111111111111111111111", userId: "U444" },
        message: { type: "text", id: "m-db", text: "/soldout A-1234" },
      },
      deps,
    );

    expect(reply).toEqual({ kind: "text", text: "⚠️ ไม่พบราคาขาย" });
    expect(failingRepo.record).toHaveBeenCalledOnce();
  });
});

describe("Daily LINE error report aggregation, routing, and scheduling", () => {
  it("aggregates all 3 scopes with full details for the Bangkok day and prunes old rows", async () => {
    const clock = makeClock("2026-12-15T14:00:00.000Z"); // 21:00 Bangkok
    const repo = createLineCommandErrorRepository(bindings.DB, clock);

    await repo.record({
      eventId: "e-1",
      occurredAt: "2026-12-15T02:30:00.000Z", // 09:30 Bangkok
      groupId: "C1",
      groupName: "Automation snazzy",
      userId: "U1",
      userDisplayName: "Book",
      eventType: "message",
      commandName: "/mess",
      rawInput: "/mess A-100 ส่งสยาม พรุ่งนี้ 25:99 โทร 081-234-5678",
      errorScope: "user_input",
      errorCategory: "invalid_messenger_command",
      errorMessage: "⚠️ ไม่สามารถบันทึกแมสได้",
    });
    await repo.record({
      eventId: "e-2",
      occurredAt: "2026-12-15T04:05:00.000Z", // 11:05 Bangkok
      groupId: "C1",
      groupName: "Automation snazzy",
      userId: "U2",
      userDisplayName: "Mint",
      eventType: "message",
      commandName: "/search",
      rawInput: "/search A-99999",
      errorScope: "business",
      errorCategory: "product_not_found",
      errorMessage: "⚠️ ไม่พบสินค้า A-99999",
    });
    await repo.record({
      eventId: "e-3",
      occurredAt: "2026-12-15T07:20:00.000Z", // 14:20 Bangkok
      groupId: "C1",
      groupName: "Automation snazzy",
      userId: "U3",
      userDisplayName: "Ace",
      eventType: "postback",
      commandName: "postback:messenger:complete",
      rawInput: "messenger=complete&token=bad",
      errorScope: "system",
      errorCategory: "line_command_network_failed",
      errorMessage: "Provider network request failed",
    });

    // Previous day (should not be included in 2026-12-15 report)
    await repo.record({
      eventId: "e-prev",
      occurredAt: "2026-12-14T10:00:00.000Z",
      groupId: "C1",
      userId: "U1",
      eventType: "message",
      commandName: "/search",
      rawInput: "/search ???",
      errorScope: "user_input",
      errorCategory: "invalid_product_id",
      errorMessage: "⚠️ รูปแบบรหัสไม่ถูกต้อง",
    });

    // Very old row (> 30 days) for retention cleanup check
    await bindings.DB.prepare(
      `INSERT INTO line_command_errors (
        id, event_id, occurred_at, bangkok_date, group_id, user_id,
        event_type, command_name, raw_input, error_scope, error_category,
        error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        "old-1",
        "e-old",
        "2026-10-01T00:00:00.000Z",
        "2026-10-01",
        "C1",
        "U1",
        "message",
        "/search",
        "/search",
        "user_input",
        "missing_product_id",
        "⚠️ ไม่พบรหัสสินค้า",
        "2026-10-01T00:00:00.000Z",
      )
      .run();

    const pushMessage = vi.fn(async () => {});
    const targetGroupId = "C99999999999999999999999999999999";
    const result = await runDailyLineErrorReport(
      {
        ...testEnv(),
        ...createTestEnv(),
        DB: bindings.DB,
        ENVIRONMENT: "staging",
        LINE_ERROR_REPORT_GROUP_ID: targetGroupId,
        __lineClientOverride: { pushMessage } as never,
      },
      { clock },
    );

    expect(result.sent).toBe(true);
    expect(result.bangkokDate).toBe("2026-12-15");
    expect(result.totalErrors).toBe(3);
    expect(result.systemErrors).toBe(1);
    expect(result.userInputErrors).toBe(1);
    expect(result.businessErrors).toBe(1);
    expect(result.prunedCount).toBe(1);
    expect(pushMessage).toHaveBeenCalledTimes(1);
    expect(result.text).toContain("รายงาน Error คำสั่ง LINE ประจำวัน (15/12/2026) [staging]");
    expect(result.text).toContain("ระบบ: 1 | พิมพ์คำสั่ง: 1 | สถานะ/เงื่อนไข: 1");
    expect(result.text).toContain("Automation snazzy (C1)");
    expect(result.text).toContain("Book (U1)");
    expect(result.text).toContain("/mess A-100 ส่งสยาม พรุ่งนี้ 25:99 โทร 081-234-5678");
    expect(result.text).toContain("Business / State Errors (1)");
    expect(result.text).toContain("Mint (U2)");
  });

  it("handles empty days according to configured mode (send all-clear by default, or silent)", async () => {
    const clock = makeClock("2026-12-15T14:00:00.000Z");
    const targetGroupId = "C99999999999999999999999999999999";

    const pushSend = vi.fn(async () => {});
    const sendResult = await runDailyLineErrorReport(
      {
        ...testEnv(),
        ...createTestEnv(),
        DB: bindings.DB,
        LINE_ERROR_REPORT_GROUP_ID: targetGroupId,
        __lineClientOverride: { pushMessage: pushSend } as never,
      },
      { clock },
    );
    expect(sendResult.sent).toBe(true);
    expect(sendResult.totalErrors).toBe(0);
    expect(pushSend).toHaveBeenCalledWith(
      targetGroupId,
      expect.stringContaining("ไม่พบ Error จากการใช้คำสั่งในกลุ่ม LINE ตลอดทั้งวันนี้"),
    );

    const pushSilent = vi.fn(async () => {});
    const silentResult = await runDailyLineErrorReport(
      {
        ...testEnv(),
        ...createTestEnv(),
        DB: bindings.DB,
        LINE_ERROR_REPORT_GROUP_ID: targetGroupId,
        LINE_ERROR_REPORT_EMPTY_DAY_MODE: "silent",
        __lineClientOverride: { pushMessage: pushSilent } as never,
      },
      { clock },
    );
    expect(silentResult.sent).toBe(false);
    expect(silentResult.reason).toBe("empty_day_silent");
    expect(pushSilent).not.toHaveBeenCalled();
  });

  it("never falls back to staff lineAllowedGroupIds when LINE_ERROR_REPORT_GROUP_ID is unset", async () => {
    const clock = makeClock("2026-12-15T14:00:00.000Z");
    const pushMessage = vi.fn(async () => {});

    const result = await runDailyLineErrorReport(
      {
        ...testEnv(),
        ...createTestEnv(),
        DB: bindings.DB,
        LINE_ERROR_REPORT_GROUP_ID: undefined,
        __lineClientOverride: { pushMessage } as never,
      },
      { clock },
    );

    expect(result.sent).toBe(false);
    expect(result.reason).toBe("no_destination_configured");
    expect(result.targetGroupId).toBeNull();
    expect(pushMessage).not.toHaveBeenCalled();
  });

  it("dispatches daily report via handleScheduled on the 21:00 Bangkok cron", async () => {
    const pushMessage = vi.fn(async () => {});
    const targetGroupId = "C99999999999999999999999999999999";

    await handleScheduled(
      {
        ...testEnv(),
        ...createTestEnv(),
        DB: bindings.DB,
        LINE_ERROR_REPORT_GROUP_ID: targetGroupId,
        __lineClientOverride: { pushMessage } as never,
      },
      DAILY_LINE_ERROR_REPORT_CRON,
      makeClock("2026-12-15T14:00:00.000Z"),
    );

    expect(pushMessage).toHaveBeenCalledTimes(1);
    expect(pushMessage).toHaveBeenCalledWith(targetGroupId, expect.stringContaining("15/12/2026"));
  });

  it("protects POST /admin/line-error-report with admin bearer auth and supports dryRun", async () => {
    const testBindings = {
      ...testEnv(),
      ...createTestEnv(),
      DB: bindings.DB,
      LINE_ERROR_REPORT_GROUP_ID: "C99999999999999999999999999999999",
    };

    const unauth = await routeRequest(
      new Request("https://example.com/admin/line-error-report", { method: "POST" }),
      testBindings,
      {} as ExecutionContext,
    );
    expect(unauth.status).toBe(401);

    const dryRunRes = await routeRequest(
      new Request("https://example.com/admin/line-error-report", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${testBindings.ADMIN_ROUTE_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ date: "2026-12-15", dryRun: true }),
      }),
      testBindings,
      {} as ExecutionContext,
    );
    expect(dryRunRes.status).toBe(200);
    const payload = (await dryRunRes.json()) as {
      ok: boolean;
      sent: boolean;
      reason: string;
      bangkokDate: string;
      targetGroupId: string;
    };
    expect(payload).toMatchObject({
      ok: true,
      sent: false,
      reason: "dry_run",
      bangkokDate: "2026-12-15",
      targetGroupId: "C99999999999999999999999999999999",
    });
  });

  it("chunks oversized daily reports safely within LINE 5000-char limit (max 5 messages)", () => {
    const manyErrors = Array.from({ length: 120 }, (_, idx) => ({
      id: `id-${idx}`,
      eventId: `evt-${idx}`,
      occurredAt: "2026-12-15T05:00:00.000Z",
      bangkokDate: "2026-12-15",
      groupId: "C1",
      groupName: "Automation snazzy",
      userId: `U${idx}`,
      userDisplayName: `Staff ${idx}`,
      eventType: "message" as const,
      commandName: `/cmd${idx}`,
      rawInput: `/cmd${idx} ${"x".repeat(120)}`,
      errorScope: "user_input" as const,
      errorCategory: `err_${idx}`,
      errorMessage: `Error message ${idx} ${"รายละเอียด ".repeat(10)}`,
      createdAt: "2026-12-15T05:00:00.000Z",
    }));

    const summary = aggregateLineCommandErrors("2026-12-15", manyErrors);
    const messages = formatDailyLineErrorReportMessages(summary);
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.length).toBeLessThanOrEqual(5);
    for (const msg of messages) {
      expect(msg.length).toBeLessThanOrEqual(5000);
    }
    expect(messages[messages.length - 1]).toContain("เกินขีดจำกัดข้อความ LINE");
  });
});
