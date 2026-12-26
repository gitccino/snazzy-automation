import type { PublicationWorkflowParams } from "./publication/types";

export type { Clock } from "./shared/time";
export type IdGenerator = { next(): string };
export type Fetcher = typeof fetch;

export interface Env {
  DB: D1Database;
  LINE_CONTEXT_BUCKET: R2Bucket;
  IMAGES_BUCKET: R2Bucket;
  IMAGES: ImagesBinding;
  LINE_COMMAND_WORKFLOW: Workflow<{
    event: import("./line/types").LineIngressEvent;
    receivedAt?: string;
    directMessengerQuote?: boolean;
    directDispatchComplete?: boolean;
    context?: import("./settings/schema").OperationContext;
  }>;
  LINE_MUTATION_FOLLOWUP_WORKFLOW: Workflow<
    import("./line/mutation-recovery").FollowupParams
  >;
  IMPORT_WORKFLOW: Workflow<import("./import/types").ImportWorkflowPayload>;
  PUBLICATION_WORKFLOW: Workflow<PublicationWorkflowParams>;
  AIRTABLE_TOKEN: string;
  GOOGLE_OAUTH_CLIENT_ID: string;
  GOOGLE_OAUTH_CLIENT_SECRET: string;
  GOOGLE_REFRESH_TOKEN: string;
  ANTHROPIC_API_KEY: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  LINE_CHANNEL_SECRET: string;
  ICLOUD_SHARED_ALBUM_TOKEN: string; // Legacy raw token or full legacy/iOS 27 shared album URL.
  ASSET_URL_SIGNING_SECRET: string;
  ADMIN_ROUTE_TOKEN: string;
  APP_CONFIG_JSON: string;
  WORKFLOW_RETRY_LIMIT?: string;
  CONFIGURATION_MODE?: "legacy" | "maintenance" | "d1";
  PUBLIC_BASE_URL?: string;
  AIRTABLE_RECAPTURES_TABLE_ID?: string;
  ENVIRONMENT?: string;
  LINE_INFERENCE_ENABLED?: string;
  LINE_INFERENCE_GROUP_ID?: string;
  LINE_INFERENCE_STAFF_IDS?: string;
}
