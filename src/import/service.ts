import { isCaptureEligible } from "./capture-cutoff";
import type { CaptureCutoff } from "../settings/schema";
import type { Clock, IdGenerator } from "../env";
import type { ImportRepository, PhotoAssetRow } from "../db/import-repository";
import type { SequenceRepository } from "../db/sequence-repository";
import type { AuditLog } from "../db/audit";
import type { AlbumSnapshot, ImageSource, SourcePhoto } from "../icloud/types";
import { workflowFailureCode, OperationalError } from "../shared/errors";
import { sha256Hex } from "../shared/ids";
import { todayBangkokDate } from "../shared/time";
import { AIRTABLE_PREVIEW_VARIANT, type AssetStore } from "./asset-store";
import type { AirtableProductsClient, AirtableRecapturesClient } from "./airtable-products";
import {
  computeGroupHash,
  computeRecaptureGroupHash,
  type GroupMarkerKind,
  groupByMarkers,
  type GroupingPhoto,
} from "./grouping";
import type { MarkerDetector } from "./marker";
import type { OrphanRange } from "./types";

export interface ImportServiceDeps {
  imageSource: ImageSource;
  marker: MarkerDetector;
  repo: ImportRepository;
  assets: AssetStore;
  clock: Clock;
  ids: IdGenerator;
  sourceAlbumId: string;
  firstImportCutoffDate: string | null;
  captureCutoffMode?: NonNullable<CaptureCutoff>["mode"];
}

export interface PersistedGroup {
  kind?: GroupMarkerKind;
  groupId: string;
  groupRowId: string;
  ordinal: number;
  markerPhotoId: string;
  attachablePhotos: Array<{ applePhotoId: string; r2Key: string }>;
}

export interface DownloadAndGroupOutcome {
  // Optional for workflow steps persisted before ignored counts were introduced.
  ignoredGroupCount?: number;
  pendingGroups: PersistedGroup[];
  heldGroups?: Array<{ groupId: string; productId: string | null; errorCode: string }>;
  orphanRange: OrphanRange | null;
  checkpointPosition: number;
}

export interface ProcessGroupDeps extends ImportServiceDeps {
  sequences: SequenceRepository;
  audit: AuditLog;
  airtable: AirtableProductsClient;
  recaptures?: AirtableRecapturesClient;
  productIdPrefix: string;
  airtableBaseId: string;
  airtableTableId: string;
  assetUrlTtlSeconds: number;
}

export interface ProcessGroupOutcome {
  outcome: "succeeded";
  productId: string;
}

function operationalizeGroupError(error: unknown): OperationalError {
  return error instanceof OperationalError
    ? error
    : new OperationalError(
        "product_group_attempt_failed",
        error instanceof Error ? error.message : "Product group attempt failed",
        true,
      );
}

async function deleteInvalidAirtableProduct(
  airtable: AirtableProductsClient,
  recordId: string,
): Promise<void> {
  try {
    await airtable.deleteProduct(recordId);
  } catch (cleanupError) {
    throw new OperationalError(
      "airtable_cleanup_failed",
      cleanupError instanceof Error
        ? cleanupError.message
        : "Airtable partial-row cleanup failed",
      true,
    );
  }
}

async function verifyKnownAirtableProduct(
  airtable: AirtableProductsClient,
  recordId: string,
  expected: Parameters<AirtableProductsClient["verifyProduct"]>[1],
  holdOnMismatch = false,
): Promise<void> {
  let verified: boolean;
  try {
    verified = await airtable.verifyProduct(recordId, expected);
  } catch (error) {
    if (
      !(error instanceof OperationalError) ||
      error.code !== "airtable_verify_invalid_response"
    ) {
      throw error;
    }
    if (!holdOnMismatch) await deleteInvalidAirtableProduct(airtable, recordId);
    throw new OperationalError(
      "airtable_verification_failed",
      "Airtable Product verification returned a malformed row",
      true,
    );
  }
  if (verified) return;
  if (!holdOnMismatch) await deleteInvalidAirtableProduct(airtable, recordId);
  throw new OperationalError(
    "airtable_verification_failed",
    "Airtable Product verification failed",
    true,
  );
}

function extensionFor(mediaType: SourcePhoto["mediaType"]): string {
  return mediaType === "image/jpeg" ? "jpg" : "bin";
}

export async function downloadAndGroupSnapshot(
  deps: ImportServiceDeps,
  importRunId: string,
): Promise<DownloadAndGroupOutcome> {
  let evidence = await deps.repo.getImportScan(importRunId);
  if (evidence === "incomplete") {
    throw new OperationalError("import_scan_incomplete", "Album scan was interrupted; owner review is required", false);
  }
  const claimed = evidence === null && await deps.repo.claimImportScan(importRunId);
  if (evidence === null && !claimed) {
    throw new OperationalError("import_scan_incomplete", "Album scan is already in progress or interrupted", false);
  }
  const current: AlbumSnapshot = await deps.imageSource.getSnapshot();
  if (current.sourceAlbumId !== deps.sourceAlbumId) {
    throw new OperationalError("source_album_identity_mismatch", "Snapshot album identity changed", false);
  }
  if (claimed) {
    evidence = current.photos.map(({ applePhotoId, position, captureAt, mediaType }) => ({ applePhotoId, position, captureAt, mediaType }));
    await deps.repo.completeImportScan(importRunId, evidence);
  }
  if (!Array.isArray(evidence)) throw new Error("Import scan evidence unavailable");
  const byId = new Map(current.photos.map(photo => [photo.applePhotoId, photo]));
  const photos = evidence.map(original => {
    const photo = byId.get(original.applePhotoId);
    if (!photo || photo.captureAt !== original.captureAt || photo.mediaType !== original.mediaType) {
      throw new OperationalError("import_snapshot_original_unavailable", "An original album photo is unavailable or changed; owner review is required", false);
    }
    return { ...photo, position: original.position };
  });
  const snapshot: AlbumSnapshot = { ...current, photos };

  const savedCheckpoint = await deps.repo.getCheckpoint(deps.sourceAlbumId);
  const firstImportCutoffDate = deps.firstImportCutoffDate;
  const captureCutoffMode = deps.captureCutoffMode;
  const cutoff = firstImportCutoffDate === null
    ? null
    : { instant: firstImportCutoffDate, mode: captureCutoffMode ?? "legacy-inclusive" as const };
  const eligiblePhotos = snapshot.photos.filter(photo => isCaptureEligible(photo.captureAt, cutoff));

  const countedBefore = new Set(await deps.repo.countedIgnoreMarkerIds(deps.sourceAlbumId, importRunId));
  const countedIgnoreMarkerIds: string[] = [];
  let markerId = "";
  let ignoring = false;
  let ignoredGroupCount = 0;
  let uncountedNewIgnoreGroup = false;
  const sortedEligiblePhotos = [...eligiblePhotos].sort((a, b) => a.position - b.position);
  const assetsByApplePhotoId = new Map<string, Pick<PhotoAssetRow, "contentHash" | "markerKind" | "r2Key">>(
    await deps.repo.findAssetsByApplePhotoIds(
      deps.sourceAlbumId,
      sortedEligiblePhotos.map((photo) => photo.applePhotoId),
    ),
  );
  const groupingPhotos: GroupingPhoto[] = [];
  const reservations = new Set(await deps.repo.manualReservations?.(deps.sourceAlbumId));
  if ([...reservations].some(id => !byId.has(id))) {
    throw new OperationalError("manual_reservation_missing", "QR scan cannot verify the manual batch boundary", false);
  }
  const downloadBytes = async (photo: SourcePhoto) =>
    (await deps.imageSource.download(photo)).arrayBuffer();
  let lookahead: { index: number; bytes: Promise<ArrayBuffer> } | undefined;
  for (const [index, photo] of sortedEligiblePhotos.entries()) {
    if (reservations.has(photo.applePhotoId)) {
      markerId = "";
      ignoring = false;
      uncountedNewIgnoreGroup = false;
      groupingPhotos.push({ applePhotoId: photo.applePhotoId, position: photo.position,
        isMarker: false, r2Key: null, manualReservation: true });
      continue;
    }
    const asset = assetsByApplePhotoId.get(photo.applePhotoId) ?? null;
    let bytes: ArrayBuffer | undefined;
    const loadBytes = async () => {
      if (bytes !== undefined) return bytes;
      const selected = lookahead?.index === index ? lookahead : undefined;
      if (selected) lookahead = undefined;
      const downloading = selected?.bytes ?? downloadBytes(photo);
      if (asset === null && lookahead === undefined) {
        for (let nextIndex = index + 1; nextIndex < sortedEligiblePhotos.length; nextIndex++) {
          const nextPhoto = sortedEligiblePhotos[nextIndex]!;
          if (nextPhoto.applePhotoId === photo.applePhotoId || reservations.has(nextPhoto.applePhotoId)) break;
          const nextAsset = assetsByApplePhotoId.get(nextPhoto.applePhotoId);
          if (nextAsset?.r2Key === null) break;
          if (nextAsset) continue;
          const nextBytes = downloadBytes(nextPhoto);
          // Observe speculative failures now and throw only when their ordered slot is reached.
          void nextBytes.catch(() => undefined);
          lookahead = { index: nextIndex, bytes: nextBytes };
          break;
        }
      }
      return bytes = await downloading;
    };
    const markerKind = asset?.markerKind ?? await deps.marker.detect(await loadBytes());
    if (markerKind === "product_start" || markerKind === "recapture_start") {
      ignoring = false;
      uncountedNewIgnoreGroup = false;
    }
    if (markerKind === "ignore_start") {
      ignoring = true;
      markerId = photo.applePhotoId;
      uncountedNewIgnoreGroup = photo.position > (savedCheckpoint ?? -1) && !countedBefore.has(markerId);
    }
    if (markerKind === "none" && uncountedNewIgnoreGroup) {
      ignoredGroupCount++;
      countedIgnoreMarkerIds.push(markerId);
      uncountedNewIgnoreGroup = false;
    }
    let r2Key = asset?.r2Key ?? null;
    if (asset === null || (!ignoring && r2Key === null)) {
      const contentHash = await sha256Hex(await loadBytes());
      if (asset !== null && contentHash !== asset.contentHash) {
        throw new OperationalError("photo_asset_content_changed", "Skipped photo bytes changed before storage", false);
      }
      if (!ignoring) {
        const existingByHash = await deps.repo.findAssetByContentHash(contentHash);
        r2Key = existingByHash?.r2Key ?? (await deps.assets.putIfAbsent(
          contentHash, extensionFor(photo.mediaType), await loadBytes(), photo.mediaType,
        )).r2Key;
      }
      if (asset === null) {
        await deps.repo.recordPhotoAsset({
          id: deps.ids.next(), sourceAlbumId: deps.sourceAlbumId,
          applePhotoId: photo.applePhotoId, contentHash, r2Key, position: photo.position,
          isMarker: markerKind === "product_start", markerKind, importRunId,
        });
        assetsByApplePhotoId.set(photo.applePhotoId, { contentHash, markerKind, r2Key });
      } else {
        await deps.repo.setAssetR2Key(deps.sourceAlbumId, photo.applePhotoId, r2Key!);
        assetsByApplePhotoId.set(photo.applePhotoId, { ...asset, r2Key });
      }
    }
    groupingPhotos.push({ applePhotoId: photo.applePhotoId, position: photo.position,
      markerKind, isMarker: markerKind === "product_start", r2Key });
  }
  const { groups, orphanPhotos } = groupByMarkers(groupingPhotos);

  const pendingGroups: PersistedGroup[] = [];
  const heldGroups: NonNullable<DownloadAndGroupOutcome["heldGroups"]> = [];
  for (const group of groups) {
    const groupHash = group.kind === "recapture_start"
      ? await computeRecaptureGroupHash(deps.sourceAlbumId, group.markerPhotoId)
      : await computeGroupHash(deps.sourceAlbumId, group.photos);
    const photos = group.photos.map(photo => ({ applePhotoId: photo.applePhotoId, r2Key: photo.r2Key }));
    const photoIds = photos.map(photo => photo.applePhotoId);
    const confirmed = await deps.repo.findConfirmedGroup(deps.sourceAlbumId, photoIds, group.kind);
    if (!confirmed && group.kind === "recapture_start") {
      const previous = await deps.repo.findGroupByHash(groupHash);
      if (previous?.state === "succeeded") {
        heldGroups.push({ groupId: previous.id, productId: null, errorCode: "confirmed_group_membership_changed" });
        continue;
      }
      if (photos.length === 1) {
        heldGroups.push({ groupId: previous?.id ?? groupHash, productId: null, errorCode: "empty_recapture" });
        continue;
      }
      if (previous && !await deps.repo.reconcileRecaptureMembers({
        groupId: previous.id, importRunId, ordinal: group.ordinal, photos,
      })) {
        heldGroups.push({ groupId: previous.id, productId: null, errorCode: "recapture_membership_changed" });
        continue;
      }
    }
    if (confirmed && confirmed.importRunId !== importRunId) continue;
    const row = await deps.repo.upsertPendingGroup({
      id: deps.ids.next(),
      importRunId,
      ordinal: group.ordinal,
      groupHash,
      firstPhotoId: group.photos[0]!.applePhotoId,
      lastPhotoId: group.photos[group.photos.length - 1]!.applePhotoId,
      photos,
    });
    if (row.state === "succeeded") {
      if (row.importRunId !== importRunId) continue;
    } else if (row.state === "failed" && row.importRunId === importRunId && row.failureReason) {
      heldGroups.push({ groupId: row.id, productId: row.productId, errorCode: row.failureReason });
      continue;
    }
    if (row.state !== "succeeded" && await deps.repo.findConfirmedOverlap(deps.sourceAlbumId, groupHash, photoIds)) {
      await deps.repo.setGroupState(row.id, "failed", { failureReason: "confirmed_group_membership_changed" });
      heldGroups.push({ groupId: row.id, productId: null, errorCode: "confirmed_group_membership_changed" });
      continue;
    }
    pendingGroups.push({
      kind: group.kind,
      groupId: groupHash,
      groupRowId: row.id,
      ordinal: group.ordinal,
      markerPhotoId: group.markerPhotoId,
      attachablePhotos: group.photos
        .filter((photo) => photo.markerKind === "none")
        .map((photo) => {
          if (photo.r2Key === null) {
            throw new OperationalError("invalid_asset_key", "Product photo has no stored original", false);
          }
          return { applePhotoId: photo.applePhotoId, r2Key: photo.r2Key };
        }),
    });
  }

  const reportedGroupIds = new Set(heldGroups.map(group => group.groupId));
  heldGroups.push(...(await deps.repo.listHistoricalHolds(importRunId))
    .filter(group => !reportedGroupIds.has(group.groupId)));

  const orphanRange: OrphanRange | null =
    orphanPhotos.length === 0
      ? null
      : {
          firstApplePhotoId: orphanPhotos[0]!.applePhotoId,
          lastApplePhotoId: orphanPhotos[orphanPhotos.length - 1]!.applePhotoId,
          count: orphanPhotos.length,
        };
  const checkpointPosition = snapshot.photos.reduce(
    (highest, photo) => Math.max(highest, photo.position),
    savedCheckpoint ?? -1,
  );

  if (evidence.length > 0) {
    const saved = await deps.repo.recordGroupingEvidence(importRunId, evidence, { version: 1, savedCheckpoint, firstImportCutoffDate, ...(captureCutoffMode === "exclusive" ? { captureCutoffMode } : {}), orphanRange, checkpointPosition, ignoredGroupCount, countedIgnoreMarkerIds });
    return { pendingGroups, orphanRange: saved.orphanRange, checkpointPosition: saved.checkpointPosition, ignoredGroupCount: saved.ignoredGroupCount, heldGroups };
  }
  return { pendingGroups, orphanRange, checkpointPosition, ignoredGroupCount, heldGroups };
}

export function signGroupPhotos(deps: Pick<ProcessGroupDeps, "assets" | "assetUrlTtlSeconds">, group: PersistedGroup) {
  return Promise.all(group.attachablePhotos.map(async ({ applePhotoId, r2Key }) => {
    if (!/^assets\/[A-Za-z0-9._-]+$/.test(r2Key)) {
      throw new OperationalError("invalid_asset_key", `Cannot expose malformed asset key for ${applePhotoId}`, false);
    }
    return {
      url: await deps.assets.signUrl(r2Key, deps.assetUrlTtlSeconds, AIRTABLE_PREVIEW_VARIANT),
      filename: r2Key.slice("assets/".length),
    };
  }));
}

export async function processRecaptureGroupAttempt(
  deps: ProcessGroupDeps,
  group: PersistedGroup,
): Promise<{ outcome: "recaptured" }> {
  const current = await deps.repo.findGroupByHash(group.groupId);
  if (!current) throw new OperationalError("recapture_group_missing", "Recapture group row is missing", false);
  if (current.state === "succeeded") return { outcome: "recaptured" };
  if (!deps.recaptures) {
    throw new OperationalError("airtable_recaptures_not_configured", "Configure AIRTABLE_RECAPTURES_TABLE_ID", false);
  }
  if (group.attachablePhotos.length === 0) {
    throw new OperationalError("empty_recapture", "A recapture requires at least one photo", false);
  }
  await deps.repo.setGroupState(group.groupRowId, "importing", {
    attemptCount: current.attemptCount + 1,
    failureReason: null,
  });
  const airtableRecordId = await deps.recaptures.saveRecapture({
    systemGroupId: group.groupId,
    uploadDate: todayBangkokDate({ now: () => new Date(current.createdAt) }),
    productImages: await signGroupPhotos(deps, group),
  });
  await deps.repo.setGroupState(group.groupRowId, "succeeded", { airtableRecordId, failureReason: null });
  return { outcome: "recaptured" };
}

export async function processProductGroupAttempt(
  deps: Pick<ProcessGroupDeps, "assets" | "assetUrlTtlSeconds" | "repo" | "sequences" | "audit" | "airtable" | "productIdPrefix" | "airtableBaseId" | "airtableTableId">,
  group: PersistedGroup,
  importRunId: string,
  options?: { manual: true },
): Promise<ProcessGroupOutcome> {
  const current = await deps.repo.findGroupByHash(group.groupId);
  if (current === null) {
    throw new OperationalError(
      "product_group_missing",
      "Product group row is missing",
      false,
    );
  }
  if (current.state === "succeeded") {
    if (current.productId === null) {
      throw new OperationalError(
        "product_group_missing_product_id",
        "Succeeded Product group is missing its Product ID",
        false,
      );
    }
    return { outcome: "succeeded", productId: current.productId };
  }
  const intendedUploadDate = todayBangkokDate({
    now: () => new Date(current.createdAt),
  });

  const filenames = options?.manual ? group.attachablePhotos.map(photo => photo.r2Key.slice("assets/".length)) : undefined;
  let productId = current.productId;
  try {
    if (group.attachablePhotos.length < 4) {
      throw new OperationalError("insufficient_product_photos", "A product requires at least four photos", false);
    }
    if (productId === null) {
      if (options?.manual) {
        if (!deps.repo.allocateManualProductId) throw new Error("manual_product_id_unavailable");
        productId = await deps.repo.allocateManualProductId(group.groupRowId, deps.productIdPrefix);
      } else {
        const nextNumber = await deps.sequences.allocateNext("product_id");
        productId = `${deps.productIdPrefix}-${nextNumber}`;
      }
      await deps.audit.record({
        correlationId: importRunId,
        actor: "system:import",
        action: "product_id_allocated",
        beforeValue: null,
        afterValue: productId,
      });
      await deps.repo.setGroupState(group.groupRowId, "importing", {
        productId,
      });
    }

    await deps.repo.setGroupState(group.groupRowId, "importing", {
      attemptCount: current.attemptCount + 1,
      failureReason: null,
    });

    const existing = await deps.airtable.findBySystemGroupId(group.groupId);
    if (existing !== null) {
      if (existing.productId !== productId) {
        throw new OperationalError("airtable_product_id_conflict", "Airtable Product ID conflicts with the allocated ID; owner review is required", false);
      }
      await verifyKnownAirtableProduct(
        deps.airtable,
        existing.recordId,
        {
          productId,
          systemGroupId: group.groupId,
          uploadDate: intendedUploadDate,
          imageCount: group.attachablePhotos.length,
          ...(filenames ? { filenames } : {}),
        },
        options?.manual,
      );
      await deps.audit.record({
        correlationId: importRunId,
        actor: "system:import",
        action: "product_group_succeeded",
        beforeValue: "importing",
        afterValue: productId,
      });
      await deps.repo.setGroupState(group.groupRowId, "succeeded", {
        productId,
        airtableRecordId: existing.recordId,
        failureReason: null,
      });
      return { outcome: "succeeded", productId };
    }
    const productImages = await signGroupPhotos(deps, group);
    const claim = await deps.repo.claimAirtableCreate({ groupId: group.groupRowId, productId, baseId: deps.airtableBaseId, tableId: deps.airtableTableId });
    if (claim !== "acquired") {
      throw new OperationalError("airtable_create_unconfirmed", "Airtable creation requires owner review", false);
    }
    const created = await deps.airtable.createProduct({
      productId,
      systemGroupId: group.groupId,
      uploadDate: intendedUploadDate,
      productImages,
    });
    await deps.repo.setGroupState(group.groupRowId, "importing", {
      airtableRecordId: created.recordId,
    });
    await verifyKnownAirtableProduct(deps.airtable, created.recordId, {
      productId,
      systemGroupId: group.groupId,
      uploadDate: intendedUploadDate,
      imageCount: group.attachablePhotos.length,
      ...(filenames ? { filenames } : {}),
    }, options?.manual);
    await deps.audit.record({
      correlationId: importRunId,
      actor: "system:import",
      action: "product_group_succeeded",
      beforeValue: "importing",
      afterValue: productId,
    });
    await deps.repo.setGroupState(group.groupRowId, "succeeded", {
      productId,
      airtableRecordId: created.recordId,
      failureReason: null,
    });
    return { outcome: "succeeded", productId };
  } catch (error) {
    const operational = operationalizeGroupError(error);
    try {
      await deps.audit.record({
        correlationId: importRunId,
        actor: "system:import",
        action: "product_group_attempt_failed",
        beforeValue: productId,
        afterValue: operational.code,
      });
    } catch (auditError) {
      throw new OperationalError(
        "product_group_attempt_failed",
        auditError instanceof Error
          ? auditError.message
          : "Product group attempt-failure audit failed",
        true,
      );
    }
    throw operational;
  }
}

export async function recordExhaustedGroupFailure(
  deps: Pick<ProcessGroupDeps, "repo" | "audit">,
  group: PersistedGroup,
  importRunId: string,
  error: unknown,
): Promise<{ productId: string | null; errorCode: string }> {
  const current = await deps.repo.findGroupByHash(group.groupId);
  const errorCode =
    workflowFailureCode(error) ?? (error instanceof OperationalError
      ? error.code
      : error instanceof Error && /^[a-z][a-z0-9_]*$/.test(error.name)
        ? error.name
        : "unknown_error");
  if (current?.state === "succeeded") {
    return { productId: current.productId, errorCode };
  }
  await deps.repo.setGroupState(group.groupRowId, "failed", {
    failureReason: errorCode,
  });
  await deps.audit.record({
    correlationId: importRunId,
    actor: "system:import",
    action: "product_group_failed",
    beforeValue: "importing",
    afterValue: errorCode,
  });
  return { productId: current?.productId ?? null, errorCode };
}

export async function finalizeImportRun(
  repo: ImportRepository,
  importRunId: string,
  sourceAlbumId: string,
  hadFailures: boolean,
  orphanPhotoCount: number,
  checkpointPosition: number,
  lineResult?: Parameters<ImportRepository["finalizeImportRun"]>[0]["lineResult"],
): Promise<void> {
  await repo.finalizeImportRun({
    id: importRunId,
    sourceAlbumId,
    status: hadFailures ? "completed_with_failures" : "completed",
    orphanPhotoCount,
    checkpointPosition,
    lineResult,
  });
}
