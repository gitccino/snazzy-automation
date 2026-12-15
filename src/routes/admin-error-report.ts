import { z } from "zod";
import type { Env } from "../env";
import { runDailyLineErrorReport } from "../monitoring/line-error-report";
import { verifyAdminBearer } from "../shared/admin-auth";

const RequestSchema = z
  .strictObject({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    dryRun: z.boolean().optional(),
    emptyDayMode: z.enum(["send", "silent"]).optional(),
  })
  .optional();

export async function handleAdminLineErrorReport(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!(await verifyAdminBearer(request, env.ADMIN_ROUTE_TOKEN))) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: z.infer<typeof RequestSchema>;
  const raw = await request.text();
  if (raw.trim().length > 0) {
    try {
      body = RequestSchema.parse(JSON.parse(raw));
    } catch {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
  }

  const result = await runDailyLineErrorReport(env, {
    bangkokDate: body?.date,
    dryRun: body?.dryRun,
    emptyDayMode: body?.emptyDayMode,
  });

  return Response.json({ ok: true, ...result });
}
