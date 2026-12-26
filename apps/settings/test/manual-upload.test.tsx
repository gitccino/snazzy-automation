import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ManualBatchView, ManualStart } from "../../../src/import/manual-types";
import { ManualUpload } from "../src/manual-upload";

function stubDialog() {
  const dialog = HTMLDialogElement.prototype;
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("edits a boundary, shows a read-only review, and dims unrelated photos on return", async () => {
  stubDialog();
  let view: ManualBatchView = { state: "editing", revision: 0, count: 8,
    starts: [{ position: 0, action: "new" }], groups: null, error: null };
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST" && typeof init.body === "string") {
      const command = JSON.parse(init.body) as { action: string; starts?: ManualStart[]; revision: number };
      expect(command.revision).toBe(view.revision);
      if (command.action === "save") view = { ...view, revision: view.revision + 1, starts: command.starts!, groups: null };
      else if (command.action === "review") view = { ...view, revision: view.revision + 1, groups: [
        { start: view.starts[0]!, count: 4 },
        { start: view.starts[1]!, count: 4, error: "code_unknown" },
      ] };
    }
    return Response.json(view);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<ManualUpload id="synthetic-batch" />);
  fireEvent.click(await screen.findByRole("button", { name: "Photo 5" }));
  fireEvent.click(screen.getByRole("button", { name: "Recapture" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Existing product code" }), { target: { value: "a-123" } });
  fireEvent.click(screen.getByRole("button", { name: "Save recapture" }));
  await screen.findByRole("button", { name: "Photo 5, Recapture group start" });
  expect(view.starts[1]).toEqual({ position: 4, action: "recapture", code: "A-123" });
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await screen.findByText("This product code was not found.");
  expect(screen.queryByRole("button", { name: "Photo 5" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Done" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByRole("button", { name: "Photo 1, New group start" }).closest("li")?.className).toBe("manual-dimmed");
  const recapture = screen.getByRole("button", { name: "Photo 5, Recapture group start" });
  expect(recapture.closest("li")?.className).not.toBe("manual-dimmed");
  fireEvent.click(recapture);
  fireEvent.click(screen.getByRole("button", { name: "Remove start" }));
  await waitFor(() => expect(view.starts).toHaveLength(1));
});

it("focuses and scrolls the first problem on Edit, shows codes and matches on tiles, and marks active popup action", async () => {
  stubDialog();
  const scrolled: Element[] = [];
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value(this: HTMLElement) { scrolled.push(this); },
  });
  let view: ManualBatchView = {
    state: "editing",
    revision: 1,
    count: 12,
    starts: [
      { position: 0, action: "new" },
      { position: 4, action: "recapture", code: "A-999" },
      { position: 8, action: "recapture", code: "A-202" },
    ],
    groups: [
      { start: { position: 0, action: "new" }, count: 4 },
      { start: { position: 4, action: "recapture", code: "A-999" }, count: 4, error: "code_unknown" },
      {
        start: { position: 8, action: "recapture", code: "A-202" },
        count: 4,
        match: { recordId: "rec202", code: "A-202", name: "Red Sneaker", image: null },
      },
    ],
    error: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST" && typeof init.body === "string") {
      const command = JSON.parse(init.body) as { action: string; starts?: ManualStart[] };
      if (command.action === "save") {
        view = { ...view, revision: view.revision + 1, starts: command.starts!, groups: null };
      }
    }
    return Response.json(view);
  }));

  render(<ManualUpload id="mobile-ux-batch" />);
  await screen.findByText("Airtable match · A-202 · Red Sneaker");
  expect(screen.queryByText("A-202")).toBeNull();
  const reviewFooter = screen.getByRole("button", { name: "Edit" }).closest("footer");
  expect(reviewFooter?.className).toBe("manual-actions");

  scrolled.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));

  const problemTile = await screen.findByRole("button", { name: "Photo 5, Recapture group start" });
  await waitFor(() => {
    expect(document.activeElement).toBe(problemTile);
    expect(scrolled).toContain(problemTile);
  });
  expect(problemTile.getAttribute("data-error")).toBe("true");
  expect(problemTile.textContent).toContain("A-999");

  const matchTile = screen.getByRole("button", { name: "Photo 9, Recapture group start" });
  expect(matchTile.closest("li")?.className).toBe("manual-dimmed");
  expect(matchTile.textContent).toContain("A-202 · Red Sneaker");

  const groupingFooter = screen.getByRole("button", { name: "Review" }).closest("footer");
  expect(groupingFooter?.className).toContain("manual-actions-sticky");

  fireEvent.click(matchTile);
  expect(screen.getByRole("button", { name: "Recapture" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "New" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("button", { name: "No" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByText("Airtable match · A-202 · Red Sneaker")).toBeTruthy();

  fireEvent.change(screen.getByRole("textbox", { name: "Existing product code" }), { target: { value: "A-105" } });
  expect(screen.queryByText("Airtable match · A-202 · Red Sneaker")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save recapture" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Photo 9, Recapture group start" }).textContent).toContain("A-105"));
  expect(screen.getByRole("button", { name: "Photo 9, Recapture group start" }).textContent).not.toContain("Red Sneaker");
});

it("scrolls retry error and completion banners into view and updates the completion heading", async () => {
  stubDialog();
  const scrolled: Element[] = [];
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value(this: HTMLElement) { scrolled.push(this); },
  });
  let step = 0;
  const groups: ManualBatchView["groups"] = [
    { start: { position: 0, action: "new" }, count: 4 },
  ];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      step += 1;
      if (step === 1) {
        return Response.json({ state: "retry", revision: 2, count: 4, starts: [{ position: 0, action: "new" }], groups, error: "apply_pending" });
      }
      return Response.json({ state: "done", revision: 3, count: 4, starts: [{ position: 0, action: "new" }], groups, error: null });
    }
    return Response.json({ state: "reviewed", revision: 1, count: 4, starts: [{ position: 0, action: "new" }], groups, error: null });
  }));

  render(<ManualUpload id="status-scroll-batch" />);
  await screen.findByRole("heading", { name: "Review upload" });

  scrolled.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("The upload paused. Retry to continue from the saved groups.");
  await waitFor(() => expect(scrolled).toContain(alert));

  scrolled.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const doneBanner = await screen.findByRole("status");
  expect(doneBanner.textContent).toBe("Upload complete.");
  await waitFor(() => expect(scrolled).toContain(doneBanner));
  expect(screen.getByRole("heading", { name: "Upload complete" })).toBeTruthy();
});

it("clears first_photo error once photo 1 starts a group", async () => {
  stubDialog();
  let view: ManualBatchView = {
    state: "editing",
    revision: 1,
    count: 8,
    starts: [{ position: 4, action: "new" }],
    groups: [{ start: { position: 4, action: "new" }, count: 4, error: "first_photo" }],
    error: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST" && typeof init.body === "string") {
      const command = JSON.parse(init.body) as { action: string; starts?: ManualStart[] };
      if (command.action === "save") {
        view = { ...view, revision: view.revision + 1, starts: command.starts!, groups: null };
      }
    }
    return Response.json(view);
  }));

  render(<ManualUpload id="first-photo-batch" />);
  await screen.findByText("Start a group on photo 1.");
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));

  const photo1 = await screen.findByRole("button", { name: "Photo 1" });
  await waitFor(() => expect(document.activeElement).toBe(photo1));
  expect(photo1.getAttribute("data-error")).toBe("true");
  expect(screen.getByRole("button", { name: "Photo 5, New group start" }).getAttribute("data-error")).toBeNull();

  fireEvent.click(photo1);
  fireEvent.click(screen.getByRole("button", { name: "New" }));
  const photo1Start = await screen.findByRole("button", { name: "Photo 1, New group start" });
  expect(photo1Start.getAttribute("data-error")).toBeNull();
  expect(screen.getByRole("button", { name: "Photo 5, New group start" }).getAttribute("data-error")).toBeNull();
});

it("sends cancellation only after staff confirm photo release", async () => {
  stubDialog();
  const cancellations: unknown[] = [];
  const view: ManualBatchView = { state: "editing", revision: 2, count: 4, starts: [], groups: null, error: null };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json(view);
    cancellations.push(JSON.parse(String(init.body)));
    return Response.json({ ...view, state: "cancelled", revision: 3, count: 0 });
  }));
  render(<ManualUpload id="cancel-batch" />);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel batch" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep batch" }));
  expect(cancellations).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Cancel batch" }));
  fireEvent.click(screen.getByRole("button", { name: "Release photos" }));
  await screen.findByText("Batch cancelled. Send /upload in LINE to scan again.");
  expect(cancellations).toEqual([{ action: "cancel", revision: 2, confirmed: true }]);
});
