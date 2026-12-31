import jpeg from "jpeg-js";
import jsQR from "jsqr";

export const MARKER_PAYLOAD = "SNAZZY_PRODUCT_START_V1";

export const IGNORE_MARKER_PAYLOAD = "SNAZZY_IGNORE_START_V1";
export const RECAPTURE_MARKER_PAYLOAD = "SNAZZY_RECAPTURE_START_V1";
export const markerPayloads = {
  product_start: MARKER_PAYLOAD,
  ignore_start: IGNORE_MARKER_PAYLOAD,
  recapture_start: RECAPTURE_MARKER_PAYLOAD,
};
export type MarkerKind = keyof typeof markerPayloads | "none";

export function detectMarkerImage(jpegBytes: Uint8Array): MarkerKind {
  const decoded = jpeg.decode(jpegBytes, { useTArray: true });

  const code = jsQR(new Uint8ClampedArray(decoded.data), decoded.width, decoded.height);
  return code?.data === MARKER_PAYLOAD ? "product_start"
    : code?.data === IGNORE_MARKER_PAYLOAD ? "ignore_start"
    : code?.data === RECAPTURE_MARKER_PAYLOAD ? "recapture_start" : "none";
}

export function isMarkerImage(jpegBytes: Uint8Array): boolean {
  return detectMarkerImage(jpegBytes) === "product_start";
}

export interface MarkerImageTransformer {
  transform(options: {
    width: number;
    height: number;
    fit: "contain";
  }): MarkerImageTransformer;
  output(options: { format: "image/jpeg" }): Promise<{ response(): Response }>;
}

export interface MarkerImagesBinding {
  input(value: ReadableStream<Uint8Array>): MarkerImageTransformer;
}

export interface MarkerDetector {
  detect(bytes: ArrayBuffer): Promise<MarkerKind>;
}

export function createMarkerDetector(
  images: MarkerImagesBinding,
  checkResponse?: (response: Response) => void,
): MarkerDetector {
  return {
    async detect(bytes) {
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      });
      const result = await images
        .input(source)
        .transform({
          width: 1024,
          height: 1024,
          fit: "contain",
        })
        .output({ format: "image/jpeg" });
      const response = result.response();
      checkResponse?.(response);
      const normalized = new Uint8Array(await response.arrayBuffer());
      return detectMarkerImage(normalized);
    },
  };
}
