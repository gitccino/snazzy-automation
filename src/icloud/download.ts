import { OperationalError } from "../shared/errors";
import { safeFetch, type SafeFetchOptions } from "../shared/http";
import type { PhotoDownloadOptions } from "./types";

export async function fetchICloudPhoto(
  url: string,
  init: RequestInit | undefined,
  { fetcher, redactUrlPatterns }: SafeFetchOptions,
  options?: PhotoDownloadOptions,
): Promise<Response> {
  if (!options?.retryExpiredUrl) return safeFetch(url, init, { fetcher, redactUrlPatterns });

  let rejectedSignedUrl = false;
  try {
    return await safeFetch(url, init, {
      redactUrlPatterns: [/^.*$/s],
      fetcher: async (input, request) => {
        const response = await fetcher(input, request);
        rejectedSignedUrl = [401, 403, 410].includes(response.status);
        return response;
      },
    });
  } catch (error) {
    if (rejectedSignedUrl) {
      throw new OperationalError("manual_download_url_rejected", "iCloud rejected a signed photo URL", true);
    }
    throw error;
  }
}
