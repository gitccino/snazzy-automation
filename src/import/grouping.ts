import type { MarkerKind } from "./marker";
import { sha256Hex } from "../shared/ids";

export interface GroupingPhoto {
  applePhotoId: string;
  position: number;
  isMarker: boolean;
  markerKind?: MarkerKind;
  r2Key: string | null;
  manualReservation?: true;
}

export type GroupMarkerKind = "product_start" | "recapture_start";

export interface GroupedProduct {
  kind: GroupMarkerKind;
  ordinal: number;
  markerPhotoId: string;
  photos: GroupingPhoto[];
}

export interface GroupingResult {
  groups: GroupedProduct[];
  orphanPhotos: GroupingPhoto[];
  ignoredPhotos: GroupingPhoto[];
}

export function groupByMarkers(photos: GroupingPhoto[]): GroupingResult {
  const groups: GroupedProduct[] = [], orphanPhotos: GroupingPhoto[] = [], ignoredPhotos: GroupingPhoto[] = [];
  let current: GroupedProduct | null = null;
  let ignoring = false;
  const flush = () => {
    if (current) groups.push(current);
    current = null;
  };
  for (const photo of [...photos].sort((a, b) => a.position - b.position)) {
    if (photo.manualReservation) {
      flush();
      ignoring = false;
      continue;
    }
    const kind = photo.markerKind ?? (photo.isMarker ? "product_start" : "none");
    if (kind === "product_start" || kind === "recapture_start") {
      flush();
      ignoring = false;
      current = { kind, ordinal: groups.length, markerPhotoId: photo.applePhotoId, photos: [photo] };
    } else if (kind === "ignore_start") {
      flush(); ignoring = true; ignoredPhotos.push(photo);
    } else if (ignoring) ignoredPhotos.push(photo);
    else if (current) current.photos.push(photo);
    else orphanPhotos.push(photo);
  }
  flush();
  return { groups, orphanPhotos, ignoredPhotos };

}

export async function computeGroupHash(
  sourceAlbumId: string,
  photos: Pick<GroupingPhoto, "applePhotoId">[],
): Promise<string> {
  const payload = JSON.stringify([
    sourceAlbumId,
    photos.map((photo) => photo.applePhotoId),
  ]);
  return sha256Hex(new TextEncoder().encode(payload));
}

export function computeRecaptureGroupHash(sourceAlbumId: string, markerPhotoId: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(["recapture", sourceAlbumId, markerPhotoId])));
}
