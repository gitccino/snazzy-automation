import type { OperationContext } from "../settings/schema";
import type { SourcePhoto } from "../icloud/types";

export interface ImportWorkflowParams {
  importRunId: string;
  sourceAlbumId: string;
  trigger: "cron" | "line" | "admin";
  context?: OperationContext;
  trustedEventId?: string;
  replyGroupId?: string;
}

export type ImportWorkflowPayload = ImportWorkflowParams
  | { kind: "verification"; importRunId: string }
  | { kind: "manual-prepare"; importRunId: string }
  | { kind: "manual-apply"; importRunId: string; generation: number };

export type ProductGroupState =
  | "pending"
  | "importing"
  | "succeeded"
  | "failed";

export interface OrphanRange {
  firstApplePhotoId: string;
  lastApplePhotoId: string;
  count: number;
}

export interface ProductGroup {
  groupId: string;
  ordinal: number;
  sourceAlbumId: string;
  photos: SourcePhoto[];
}

export interface ImportRunResult {
  ignoredGroupCount?: number;
  importRunId: string;
  succeededProductIds: string[];
  succeededRecaptureCount?: number;
  failedGroups: Array<{
    groupId: string;
    productId: string | null;
    errorCode: string;
  }>;
}
