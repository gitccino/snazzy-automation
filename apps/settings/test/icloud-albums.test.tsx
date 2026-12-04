import "@testing-library/jest-dom/vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ICloudAlbums } from "../src/components/icloud-albums";
import { BangkokCutoffPicker } from "../src/components/date-time-picker";
import { sampleView } from "./sample";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fixture() {
  const view = sampleView();
  view.activeICloudSourceId = "current";
  view.record.settings.ICLOUD_ALBUMS = [{
    sourceAlbumId: "current", name: "Current album", url: null, startDate: null, endDate: null,
  }];
  return view;
}

it("shows current albums even when the range and link are missing", () => {
  render(<ICloudAlbums view={fixture()} onSaved={vi.fn()} onReload={vi.fn()} />);
  expect(screen.getByText("Current album")).toBeTruthy();
  expect(screen.getByText("Active for uploads")).toBeTruthy();
  expect(screen.getByText("No date range")).toBeTruthy();
  expect(screen.getByText("No share link")).toBeTruthy();
});

it("asks for a populated album cutoff, keeps manual dates after a rejected save, and sends UTC", async () => {
  const fetcher = vi.fn(async (url: string, _init: RequestInit) => url.endsWith("/inspect")
    ? Response.json({ ok: true, value: { sourceAlbumId: "new", isEmpty: false, mapping: null, savedImport: null } })
    : Response.json({ ok: false, code: "invalid_settings", fieldErrors: { albums: "Dates overlap." } }, { status: 400 }));
  vi.stubGlobal("fetch", fetcher);
  render(<ICloudAlbums view={fixture()} onSaved={vi.fn()} onReload={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Switch album" }));
  fireEvent.change(screen.getByLabelText("New album share link"), { target: { value: "https://photos.icloud.com/shared/album/new" } });
  fireEvent.click(screen.getByRole("button", { name: "Verify link" }));
  await screen.findByText("This album already contains photos.");
  fireEvent.change(screen.getByLabelText("New album name"), { target: { value: "New album" } });
  const starts = screen.getAllByLabelText("First photo added");
  const ends = screen.getAllByLabelText("Last photo added");
  fireEvent.change(starts[0]!, { target: { value: "2026-10-01" } });
  fireEvent.change(ends[0]!, { target: { value: "2026-10-31" } });
  fireEvent.change(starts[1]!, { target: { value: "2026-11-26" } });
  fireEvent.change(ends[1]!, { target: { value: "2026-11-26" } });
  fireEvent.click(screen.getByRole("button", { name: "Review switch" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/cutoff/i);
  fireEvent.change(screen.getByLabelText("Capture-time cutoff date"), { target: { value: "2026-11-26" } });
  fireEvent.change(screen.getByLabelText("Bangkok time"), { target: { value: "14:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Review switch" }));
  fireEvent.click(screen.getByLabelText(/paused LINE commands/i));
  fireEvent.click(screen.getByRole("button", { name: "Confirm switch" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Dates overlap.");
  expect((screen.getAllByLabelText<HTMLInputElement>("First photo added")[0]!).value).toBe("2026-10-01");
  expect(JSON.parse(fetcher.mock.calls[1]![1].body as string)).toMatchObject({
    captureAfterUtc: "2026-11-26T07:00:00.000Z",
    outgoing: { startDate: "2026-10-01", endDate: "2026-10-31" },
  });
});

it("shows the Bangkok cutoff at full stored precision without changing it", () => {
  const onChange = vi.fn();
  render(<BangkokCutoffPicker label="Photo cutoff" value="2026-11-26T07:00:12.345Z" onChange={onChange} />);
  expect(screen.getByLabelText<HTMLInputElement>("Photo cutoff date").value).toBe("2026-11-26");
  expect(screen.getByLabelText<HTMLInputElement>("Bangkok time").value).toBe("14:00:12.345");
  expect(onChange).not.toHaveBeenCalled();
});

it("keeps manual edits when rechecking the same mapped album", async () => {
  const link = "https://photos.icloud.com/shared/album/empty";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    ok: true,
    value: {
      sourceAlbumId: "empty", isEmpty: true, savedImport: null,
      mapping: { sourceAlbumId: "empty", name: "Saved name", url: link, startDate: null, endDate: null },
    },
  })));
  render(<ICloudAlbums view={fixture()} onSaved={vi.fn()} onReload={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Switch album" }));
  fireEvent.change(screen.getByLabelText("New album share link"), { target: { value: link } });
  fireEvent.click(screen.getByRole("button", { name: "Verify link" }));
  const name = await screen.findByLabelText<HTMLInputElement>("New album name");
  expect(name.value).toBe("Saved name");
  fireEvent.change(name, { target: { value: "Draft name" } });
  fireEvent.click(screen.getByRole("button", { name: "Verify link" }));
  await screen.findByRole("button", { name: "Verify link" });
  await waitFor(() => expect(screen.getByRole("button", { name: "Verify link" })).toBeEnabled());
  expect(name.value).toBe("Draft name");
});
