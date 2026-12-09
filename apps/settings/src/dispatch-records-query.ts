import type { RecordsRequest } from "./components/panelo-ui/blocks/tables/two/records-table";

export const dispatchRecordsEndpoint = "/api/dispatch/records";

export function recordsEndpoint(request: RecordsRequest) {
  const params = new URLSearchParams();
  if (request.query.trim()) params.set("q", request.query.trim());
  if (request.day) params.set("day", request.day);
  for (const id of request.filters.methodId ?? []) params.append("method", id);
  for (const stage of request.filters.stage ?? []) params.append("stage", stage);
  if (request.sort && (request.sort.column !== "recordedAt" || request.sort.dir !== "desc")) {
    params.set("sort", request.sort.column);
    params.set("direction", request.sort.dir);
  }
  if (request.page) params.set("page", String(request.page));
  if (request.pageSize !== 20) params.set("size", String(request.pageSize));
  return params.size ? `${dispatchRecordsEndpoint}?${params}` : dispatchRecordsEndpoint;
}

