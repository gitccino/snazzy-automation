import { OperationalError, possibleWriteFailure, prewriteFailure } from "../shared/errors";
import { inventoryStatusCommands, type InventoryStatusCommand } from "./inventory-status-rules";
import { actorText, notFoundText } from "./messages";
import type { CommandReply, SoldoutDeps } from "./soldout";
import type { InventoryProduct, LineActor, PendingLineCommand, SaleValues } from "./types";

function confirmation(
  pending: PendingLineCommand,
  command: InventoryStatusCommand,
  product?: Pick<InventoryProduct, "imageUrl" | "brandName"> | null,
): CommandReply {
  return {
    kind: "buttons",
    statusChange: {
      command,
      productId: pending.productId,
      fromStatus: pending.before.inventoryStatus,
      toStatus: pending.after.inventoryStatus,
      imageUrl: product?.imageUrl ?? null,
      brandName: product?.brandName ?? null,
    },
    text: `ยืนยันเปลี่ยนสถานะ ${pending.productId} จาก ${pending.before.inventoryStatus} เป็น ${pending.after.inventoryStatus}`,
    approveData: `action=inventory-status&decision=approve&token=${pending.token}`,
    rejectData: `action=inventory-status&decision=reject&token=${pending.token}`,
  };
}

function expired(): CommandReply {
  return { kind: "text", text: "⚠️ คำยืนยันหมดอายุ ถูกใช้แล้ว หรือเป็นของผู้ใช้อื่น" };
}

function busy(): CommandReply {
  return { kind: "text", text: "⚠️ สินค้านี้มีรายการเปลี่ยนสถานะค้างอยู่ กรุณาลองอีกครั้งภายหลัง" };
}

function success(pending: PendingLineCommand): CommandReply {
  return { kind: "text", text: `✅ เปลี่ยนสถานะ ${pending.productId} เป็น ${pending.after.inventoryStatus} แล้ว` };
}

export async function prepareInventoryStatus(
  input: { command: InventoryStatusCommand; productId: string },
  requester: LineActor,
  sourceEventId: string,
  deps: SoldoutDeps,
): Promise<CommandReply> {
  const existing = await deps.repo.findPendingBySourceEvent(sourceEventId);
  if (existing) {
    if (existing.status !== "pending") return expired();
    let product: InventoryProduct | null;
    try {
      product = await deps.inventory.findByProductId(existing.productId);
    } catch (error) {
      throw prewriteFailure(error);
    }
    return confirmation(existing, input.command, product);
  }

  const recovery = await deps.mutation.recover(input.productId, requester.groupId);
  if (recovery.status === "busy") return busy();

  let product: InventoryProduct | null;
  try {
    product = await deps.inventory.findByProductId(input.productId);
  } catch (error) {
    throw prewriteFailure(error);
  }
  if (!product) return { kind: "text", text: notFoundText(input.productId) };
  const commandStatus = inventoryStatusCommands[input.command];
  if (product.inventoryStatus !== "In" && product.inventoryStatus !== commandStatus) {
    return { kind: "text", text: `⚠️ ใช้ /${input.command} กับ ${input.productId} ที่มีสถานะ ${product.inventoryStatus} ไม่ได้` };
  }

  const before: SaleValues = {
    inventoryStatus: product.inventoryStatus,
    soldPrice: product.soldPrice,
    soldAt: product.soldAt,
    soldBy: product.soldBy,
  };
  const pending = await deps.repo.createPending({
    ...(deps.context ? { context: deps.context } : {}),
    token: deps.ids.next(),
    sourceEventId,
    applyEventId: null,
    kind: "inventory-status",
    status: "pending",
    requesterUserId: requester.userId,
    groupId: requester.groupId,
    productId: input.productId,
    soldPrice: null,
    before,
    after: { ...before, inventoryStatus: before.inventoryStatus === "In" ? commandStatus : "In" },
    targetActionId: null,
    expiresAt: new Date(deps.clock.now().getTime() + 10 * 60_000).toISOString(),
  });
  if (!pending) return busy();
  return { ...confirmation(pending, input.command, product), recoveryWarning: recovery.warning };
}

export async function resolveInventoryStatus(
  decision: "approve" | "reject",
  token: string,
  actor: LineActor,
  applyEventId: string,
  correlationId: string,
  deps: SoldoutDeps,
): Promise<CommandReply> {
  const recovery = await deps.mutation.recoverToken(token, actor.groupId, actor.userId);
  if (recovery.status === "busy") return busy();
  const pending = await deps.repo.claimPending(
    token, actor.groupId, "inventory-status", applyEventId, deps.clock.now().toISOString(), actor.userId,
  );
  if (!pending) return expired();
  if (pending.status === "approved") return success(pending);

  const resolver = actorText(actor.displayName, actor.userId);
  if (decision === "reject") {
    await deps.repo.resolvePending(token, applyEventId, "rejected", resolver);
    return { kind: "text", text: `ยกเลิกการเปลี่ยนสถานะ ${pending.productId} แล้ว` };
  }

  let writeAttemptedOrPossible = false;
  try {
    const product = await deps.inventory.findByProductId(pending.productId);
    if (await deps.mutation.hasPossibleWrite(token)) {
      writeAttemptedOrPossible = true;
      if (!product || product.inventoryStatus !== pending.after.inventoryStatus) {
        throw new OperationalError("line_inventory_status_unconfirmed", "Airtable status update could not be confirmed", true);
      }
    } else {
      if (!product || product.inventoryStatus !== pending.before.inventoryStatus) {
        await deps.repo.resolvePending(token, applyEventId, "rejected", resolver);
        return { kind: "text", text: product
          ? `⚠️ สถานะ ${pending.productId} เปลี่ยนแล้ว กรุณาส่งคำสั่งใหม่`
          : notFoundText(pending.productId) };
      }
      writeAttemptedOrPossible = true;
      try {
        await deps.mutation.write(pending, product.recordId, resolver, correlationId);
      } catch (error) {
        if (!await deps.mutation.hasPossibleWrite(token)) throw error;
        const written = await deps.inventory.findByProductId(pending.productId);
        if (written?.inventoryStatus !== pending.after.inventoryStatus) throw error;
      }
    }

    await deps.repo.finalizeAction({
      pendingToken: token, applyEventId, targetActionId: null,
      groupId: actor.groupId, productId: pending.productId, kind: pending.kind,
      before: pending.before, after: pending.after, actor: resolver, correlationId,
    });
    await deps.mutation.committed(pending.productId);
    return { ...success(pending), recoveryWarning: recovery.warning };
  } catch (error) {
    if (writeAttemptedOrPossible) {
      await deps.repo.resetPending(token, applyEventId);
      throw possibleWriteFailure(error);
    }
    try {
      await deps.repo.resetPending(token, applyEventId);
    } catch {
      throw error;
    }
    throw prewriteFailure(error);
  }
}
