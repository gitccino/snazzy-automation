import type { OperationContext } from "../settings/schema";
import type { MutationCoordinator } from "./mutation-recovery";
import type { LineRepository } from "../db/line-repository";
import { possibleWriteFailure, prewriteFailure } from "../shared/errors";
import type { IdGenerator } from "../shared/ids";
import type { Clock } from "../shared/time";
import { matchesSaleValues, type InventoryClient } from "./airtable-inventory";
import {
  actorText,
  alreadyOutText,
  notFoundText,
  parseErrorText,
  soldoutMessages,
} from "./messages";
import type {
  InventoryProduct,
  LineActor,
  PendingLineCommand,
  SaleValues,
} from "./types";
import type { SearchCardReply } from "./search-card";
import type { InventoryStatusCommand } from "./inventory-status-rules";

const approvalRepeatWindowMs = 1_000;

export type CommandReply = (
  | { kind: "silent"; text?: never }
  | { kind: "quoted-text"; text: string; quoteToken: string }
  | SearchCardReply
  | {
      kind: "text";
      text: string;
      revertSuccess?: boolean;
      alreadyOut?: InventoryProduct;
    }
  | {
      kind: "buttons";
      text: string;
      approveData: string;
      rejectData: string;
      sale?: { productId: string; soldPrice: number; imageUrl?: string | null };
      revert?: { productId: string; before: SaleValues; after: SaleValues };
      statusChange?: {
        command: InventoryStatusCommand;
        productId: string;
        fromStatus: string;
        toStatus: string;
        imageUrl?: string | null;
        brandName?: string | null;
      };
    }
) & { recoveryWarning?: string };

export interface SoldoutDeps {
  context?: OperationContext;
  mutation: MutationCoordinator;
  inventory: InventoryClient;
  repo: LineRepository;
  clock: Clock;
  ids: IdGenerator;
}

const soldoutStatuses = ["In", "Reserve", "Trade"];

function confirmationReply(pending: PendingLineCommand, imageUrl?: string | null): CommandReply {
  const price = pending.soldPrice;
  if (price === null) {
    throw new Error("soldout pending command has no price");
  }
  return {
    kind: "buttons",
    sale: { productId: pending.productId, soldPrice: price, imageUrl },
    text: `ยืนยันขาย ${pending.productId} ราคา ${price.toLocaleString("en-US")} บาท`,
    approveData: `action=soldout&decision=approve&token=${pending.token}`,
    rejectData: `action=soldout&decision=reject&token=${pending.token}`,
  };
}

export async function prepareSoldout(
  input: { productId: string; soldPrice: number },
  requester: LineActor,
  sourceEventId: string,
  confirmationEnabled: boolean,
  deps: SoldoutDeps,
): Promise<CommandReply> {
  if (!Number.isSafeInteger(input.soldPrice) || input.soldPrice <= 0) {
    return { kind: "text", text: parseErrorText("invalid_price") };
  }

  const existing = await deps.repo.findPendingBySourceEvent(sourceEventId);
  if (existing !== null) {
    if (["failed", "rejected", "expired"].includes(existing.status))
      return { kind: "text", text: soldoutMessages.expired };
    if (confirmationEnabled) {
      let product: InventoryProduct | null;
      try {
        product = await deps.inventory.findByProductId(existing.productId);
      } catch (error) {
        throw prewriteFailure(error);
      }
      return confirmationReply(existing, product?.imageUrl);
    }
    return resolveSoldout(
      "approve",
      existing.token,
      requester,
      sourceEventId,
      sourceEventId,
      deps,
    );
  }

  const recovery = await deps.mutation.recover(
    input.productId,
    requester.groupId,
  );
  if (recovery.status === "busy")
    return {
      kind: "text",
      text: `⚠️ มีงานปรับปรุงสินค้า ${input.productId} กำลังทำงานอยู่ กรุณาลองอีกครั้งภายหลัง`,
    };
  let product: InventoryProduct | null;
  try {
    product = await deps.inventory.findByProductId(input.productId);
  } catch (error) {
    throw prewriteFailure(error);
  }
  if (product === null) {
    return { kind: "text", text: notFoundText(input.productId) };
  }
  if (product.inventoryStatus === "Out") {
    return {
      kind: "text",
      text: alreadyOutText(product),
      alreadyOut: product,
      recoveryWarning: recovery.warning,
    };
  }

  if (!soldoutStatuses.includes(product.inventoryStatus)) {
    return {
      kind: "text",
      text: `ไม่สามารถบันทึกการขาย ${product.productId} ได้ เนื่องจากสถานะปัจจุบันคือ ${product.inventoryStatus}`,
    };
  }

  const before: SaleValues = {
    inventoryStatus: product.inventoryStatus,
    soldPrice: product.soldPrice,
    soldAt: product.soldAt,
    soldBy: product.soldBy,
  };
  const candidate: PendingLineCommand = {
    ...(deps.context ? { context: deps.context } : {}),
    token: deps.ids.next(),
    sourceEventId,
    applyEventId: null,
    kind: "soldout",
    status: "pending",
    requesterUserId: requester.userId,
    groupId: requester.groupId,
    productId: input.productId,
    soldPrice: input.soldPrice,
    before,
    after: {
      inventoryStatus: "Out",
      soldPrice: input.soldPrice,
      soldAt: null,
      soldBy: null,
    },
    targetActionId: null,
    expiresAt: new Date(deps.clock.now().getTime() + 10 * 60_000).toISOString(),
  };
  const pending =
    (await deps.repo.createPending(candidate)) ??
    (await deps.repo.findPendingBySourceEvent(sourceEventId));
  if (pending === null) {
    return { kind: "text", text: soldoutMessages.pending(input.productId) };
  }

  const reply = confirmationEnabled
    ? confirmationReply(pending, product.imageUrl)
    : await resolveSoldout(
        "approve",
        pending.token,
        requester,
        sourceEventId,
        sourceEventId,
        deps,
      );
  return { ...reply, recoveryWarning: recovery.warning };
}

export async function resolveSoldout(
  decision: "approve" | "reject",
  token: string,
  actor: LineActor,
  applyEventId: string,
  correlationId: string,
  deps: SoldoutDeps,
  tappedAt?: number,
): Promise<CommandReply> {
  const startedAt = deps.clock.now().getTime();
  const recentSince = new Date(Math.min(tappedAt ?? startedAt, startedAt) - approvalRepeatWindowMs).toISOString();
  const recovery = await deps.mutation.recoverToken(token, actor.groupId);
  const nowIso = deps.clock.now().toISOString();
  const pending = recovery.status === "busy" ? null : await deps.repo.claimPending(
    token,
    actor.groupId,
    "soldout",
    applyEventId,
    nowIso,
  );
  if (pending === null) {
    if (decision === "approve" && await deps.repo.isDuplicateSoldoutApproval(
      token, actor.groupId, applyEventId, recentSince,
    )) return { kind: "silent" };
    return {
      kind: "text",
      text: recovery.status === "busy"
        ? "⚠️ มีงานปรับปรุงสินค้ากำลังทำงานอยู่ กรุณาลองอีกครั้งภายหลัง"
        : soldoutMessages.expired,
    };
  }
  if (pending.status === "approved" && pending.soldPrice !== null) {
    return { kind: "text", text: soldoutMessages.success(pending.productId) };
  }

  const resolver = actorText(actor.displayName, actor.userId);
  if (decision === "reject") {
    await deps.repo.resolvePending(token, applyEventId, "rejected", resolver);
    return { kind: "text", text: soldoutMessages.cancelled(pending.productId) };
  }
  if (pending.soldPrice === null) {
    await deps.repo.resolvePending(token, applyEventId, "rejected", resolver);
    return { kind: "text", text: soldoutMessages.invalidConfirmationPrice };
  }

  const recoveringMutation =
    pending.after.soldAt !== null && pending.after.soldBy !== null;
  let mutationIntentPersisted = recoveringMutation;
  try {
    const product = await deps.inventory.findByProductId(pending.productId);
    if (product === null) {
      await deps.repo.resolvePending(token, applyEventId, "rejected", resolver);
      return { kind: "text", text: notFoundText(pending.productId) };
    }

    const after: SaleValues = mutationIntentPersisted
      ? pending.after
      : {
          inventoryStatus: "Out",
          soldPrice: pending.soldPrice,
          soldAt: nowIso,
          soldBy: resolver,
        };
    if (!mutationIntentPersisted) {
      mutationIntentPersisted = true;
      await deps.repo.setPendingAfter(token, applyEventId, after);
    }

    if (matchesSaleValues(product, pending.before)) {
      await deps.mutation.write(
        { ...pending, after },
        product.recordId,
        resolver,
        correlationId,
      );
    } else if (!recoveringMutation || !matchesSaleValues(product, after)) {
      await deps.repo.resolvePending(token, applyEventId, "rejected", resolver);
      return {
        kind: "text",
        text: soldoutMessages.changed,
      };
    }

    await deps.repo.finalizeAction({
      pendingToken: token,
      applyEventId,
      targetActionId: null,
      groupId: actor.groupId,
      productId: pending.productId,
      kind: "soldout",
      before: pending.before,
      after,
      actor: resolver,
      correlationId,
    });
    await deps.mutation.committed(pending.productId);
    return {
      kind: "text",
      text: soldoutMessages.success(pending.productId),
      recoveryWarning: recovery.status === "ready" ? recovery.warning : undefined,
    };
  } catch (error) {
    if (mutationIntentPersisted) {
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
