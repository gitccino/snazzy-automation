import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { deriveSourceAlbumId } from "../../src/icloud/client.ts";
import { sampleView } from "./test/sample.ts";
import {
  iCloudAlbumRequests,
  parseSaveSectionRequest,
  parseStoredSettings,
} from "../../src/settings/schema.ts";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  server: {
    allowedHosts: [".trycloudflare.com"],
  },
  plugins: [
    react(),
    tailwind(),
    {
      name: "disposable-local-settings",
      apply: "serve",
      configureServer(server) {
        let view = sampleView();
        const shareUrl = "https://photos.icloud.com/shared/album/sample-current";
        view.activeICloudSourceId = "sample-current";
        view.record.settings.ICLOUD_ALBUMS = [
          { sourceAlbumId: "sample-current", name: "Current sample album", url: shareUrl, startDate: "2026-11-01", endDate: "2026-11-18" },
          { sourceAlbumId: "sample-historical", name: "Earlier sample album", url: null, startDate: "2026-10-01", endDate: "2026-10-31" },
        ];
        server.middlewares.use("/api", async (req, res) => {
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          const send = (value: unknown, status = 200) => {
            res.statusCode = status;
            res.end(JSON.stringify(value));
          };
          if (req.method === "GET" && req.url === "/settings")
            return send({ ok: true, value: view });
          if (req.method === "GET" && req.url === "/settings/export")
            return send({
              schemaVersion: 1,
              environment: "local sample",
              revision: view.record.revision,
              exportedAt: new Date().toISOString(),
              settings: view.record.settings,
              deployment: view.deployment,
            });
          if (req.method === "POST" && req.url?.startsWith("/settings/icloud-albums/")) {
            try {
              let body = "";
              for await (const chunk of req) {
                body += chunk;
                if (Buffer.byteLength(body) > 32768)
                  return send({ ok: false, code: "invalid_settings" }, 400);
              }
              const input = JSON.parse(body);
              const albums = view.record.settings.ICLOUD_ALBUMS;
              const cutoff = view.record.settings.ICLOUD_IMPORT_CUTOFFS ?? {};
              const action = req.url.split("/").at(-1);
              const identify = (url: string) => url === shareUrl ? "sample-current" : deriveSourceAlbumId(url);
              if (action === "inspect") {
                const { shareUrl: link } = iCloudAlbumRequests.inspect.parse(input);
                const sourceAlbumId = await identify(link);
                return send({ ok: true, value: {
                  sourceAlbumId, isEmpty: !link.includes("populated") && link !== shareUrl,
                  mapping: albums.find(album => album.sourceAlbumId === sourceAlbumId) ?? null,
                  savedImport: Object.hasOwn(cutoff, sourceAlbumId)
                    ? { cutoff: cutoff[sourceAlbumId], checkpoint: null } : null,
                } });
              }
              if (input.expectedRevision !== view.record.revision)
                return send({ ok: false, code: "revision_conflict" }, 409);
              const settings = { ...view.record.settings };
              let active = view.activeICloudSourceId;
              if (action === "edit") {
                const { sourceAlbumId, name, startDate, endDate } = iCloudAlbumRequests.edit.parse(input);
                settings.ICLOUD_ALBUMS = albums.map(album => album.sourceAlbumId === sourceAlbumId
                  ? { ...album, name, startDate, endDate } : album);
              } else if (action === "switch") {
                const { outgoing, incoming, captureAfterUtc } = iCloudAlbumRequests.switch.parse(input);
                const { shareUrl: url, ...details } = incoming;
                const sourceAlbumId = await identify(url);
                settings.ICLOUD_ALBUMS = albums.filter(album => album.sourceAlbumId !== sourceAlbumId)
                  .map(album => album.sourceAlbumId === active ? { ...album, ...outgoing } : album);
                settings.ICLOUD_ALBUMS.push({ sourceAlbumId, url, ...details });
                if (sourceAlbumId !== active) {
                  settings.ICLOUD_ACTIVE_SOURCE_ID = sourceAlbumId;
                  settings.ICLOUD_IMPORT_CUTOFFS = { ...cutoff,
                    ...(active && !Object.hasOwn(cutoff, active) ? { [active]: null } : {}),
                    [sourceAlbumId]: Object.hasOwn(cutoff, sourceAlbumId) ? cutoff[sourceAlbumId]!
                      : captureAfterUtc ? { instant: captureAfterUtc, mode: "exclusive" } : null,
                  };
                  active = sourceAlbumId;
                }
              } else if (action === "cutoff") {
                const { sourceAlbumId, captureAfterUtc } = iCloudAlbumRequests.cutoff.parse(input);
                if (sourceAlbumId !== active) return send({ ok: false, code: "revision_conflict" }, 409);
                settings.ICLOUD_IMPORT_CUTOFFS = { ...cutoff,
                  [sourceAlbumId]: captureAfterUtc ? { instant: captureAfterUtc, mode: "exclusive" } : null,
                };
              } else return send({ ok: false, code: "invalid_settings" }, 400);
              view = { ...view, activeICloudSourceId: active, record: {
                ...view.record, revision: view.record.revision + 1, updatedAt: new Date().toISOString(),
                settings: parseStoredSettings(settings),
              } };
              return send({ ok: true, value: view });
            } catch {
              return send({ ok: false, code: "invalid_settings" }, 400);
            }
          }
          if (req.method === "POST" && req.url === "/settings/next-product-number")
            return send({ ok: false, code: "provider_unavailable" }, 503);
          if (
            req.method === "POST" &&
            (req.url === "/settings/test-connection" ||
              req.url?.startsWith("/settings/test/"))
          )
            return send({ ok: false, code: "provider_unavailable" }, 503);
          if (
            req.method === "PATCH" &&
            req.url?.startsWith("/settings/sections/")
          ) {
            try {
              let body = "";
              for await (const chunk of req) {
                body += chunk;
                if (Buffer.byteLength(body) > 32768)
                  return send({ ok: false, code: "invalid_settings" }, 400);
              }
              const input = parseSaveSectionRequest(JSON.parse(body));
              if (req.url !== `/settings/sections/${input.section}`)
                return send({ ok: false, code: "invalid_settings" }, 400);
              if (input.expectedRevision !== view.record.revision)
                return send({ ok: false, code: "revision_conflict" }, 409);
              const candidate = parseStoredSettings({
                ...view.record.settings,
                ...input.changes,
              });
              const airtableChanged = Object.keys(input.changes).some(
                (key) =>
                  key.startsWith("AIRTABLE_") &&
                  candidate[key as keyof typeof candidate] !==
                    view.record.settings[key as keyof typeof candidate],
              );
              if (airtableChanged && !input.acknowledgeAirtableChange)
                return send({ ok: false, code: "confirmation_required" }, 409);
              view = {
                ...view,
                record: {
                  ...view.record,
                  settings: candidate,
                  revision: view.record.revision + 1,
                  updatedAt: new Date().toISOString(),
                },
              };
              return send({ ok: true, value: view });
            } catch {
              return send({ ok: false, code: "invalid_settings" }, 400);
            }
          }
          send({ ok: false, code: "not_found" }, 404);
        });
      },
    },
  ],
});
