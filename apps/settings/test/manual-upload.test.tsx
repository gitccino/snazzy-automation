import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ManualBatchView, ManualStart } from "../../../src/import/manual-types";
import { ManualUpload } from "../src/manual-upload";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("edits a boundary, shows a read-only review, and dims unrelated photos on return", async () => {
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
  const dialog = screen.getByRole("dialog", { name: "Photo 5" });
  expect(dialog.querySelector("img")?.getAttribute("src")).toBe("/api/upload/synthetic-batch/photo/4");
  const input = screen.getByRole("textbox", { name: "Existing product code" });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "invalid" } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(input.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
  fireEvent.change(input, { target: { value: "a-123" } });
  expect(input.hasAttribute("aria-invalid")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name: "Photo 5, Recapture group start" });
  expect(view.starts[1]).toEqual({ position: 4, action: "recapture", code: "A-123" });
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  const warning = await screen.findByText("A-123 not found");
  const row = warning.closest("li")!;
  expect(within(row).getByText("Recapture")).toBeTruthy();
  expect(warning.closest(".manual-review-strip")).toBeTruthy();
  expect(row.textContent?.match(/A-123/g)).toHaveLength(1);
  expect(screen.queryByText("This product code was not found.")).toBeNull();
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

it("previews both ends of a strip, expands hidden photos and keeps navigation within the group", async () => {
  const starts: ManualStart[] = [{ position: 0, action: "new" }, { position: 5, action: "ignore" }];
  const fetcher = vi.fn(async () => Response.json({
    state: "reviewed", revision: 1, count: 16, starts,
    groups: [{ start: starts[0], count: 5 }, { start: starts[1], count: 11 }], error: null,
  }));
  vi.stubGlobal("fetch", fetcher);
  render(<ManualUpload id="strips" />);
  await screen.findByText("2 groups · 16 photos");
  const [short, long] = screen.getAllByRole("listitem");
  expect(within(short).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual([
    "View photo 1", "View photo 2", "View photo 3", "View photo 4", "View photo 5",
  ]);
  const more = within(long).getByRole("button", { name: "Show all 11 photos, Photos 6–16" });
  expect(more.textContent).toBe("+7");
  expect(within(long).getAllByRole("button").map(button => button.textContent || button.getAttribute("aria-label"))).toEqual([
    "View photo 6", "View photo 7", "+7", "View photo 15", "View photo 16",
  ]);
  fireEvent.click(more);
  const dialog = screen.getByRole("dialog", { name: "Photos 6–16" });
  expect(within(dialog).getAllByRole("button", { name: /View photo/ })).toHaveLength(11);
  fireEvent.click(within(dialog).getByRole("button", { name: "View photo 16" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Next photo" }));
  expect(dialog.querySelector("img")?.getAttribute("src")).toBe("/api/upload/strips/photo/5");
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  expect(within(dialog).getByRole("heading").textContent).toBe("Photo 16");
  const point = { clientX: 175, clientY: 100 };
  fireEvent.touchStart(dialog.querySelector("img")!, { touches: [point], changedTouches: [point] });
  fireEvent.touchEnd(dialog.querySelector("img")!, { changedTouches: [{ clientX: 50, clientY: 101 }] });
  expect(within(dialog).getByRole("heading").textContent).toBe("Photo 6");
  fireEvent.click(within(dialog).getByRole("button", { name: "Close preview" }));
  await waitFor(() => expect(document.activeElement).toBe(more));
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("focuses and scrolls the first problem on Edit, shows codes on group starts and preserves match details, and marks active popup action", async () => {
  const scrolled: Element[] = [];
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value(this: HTMLElement) { scrolled.push(this); },
  });
  let view: ManualBatchView = {
    state: "editing",
    revision: 1,
    count: 13,
    starts: [
      { position: 0, action: "new" },
      { position: 4, action: "recapture", code: "A-999" },
      { position: 8, action: "recapture", code: "A-202" },
      { position: 12, action: "ignore" },
    ],
    groups: [
      { start: { position: 0, action: "new" }, count: 4 },
      { start: { position: 4, action: "recapture", code: "A-999" }, count: 4, error: "code_unknown" },
      {
        start: { position: 8, action: "recapture", code: "A-202" },
        count: 4,
        match: { recordId: "rec202", code: "A-202", name: "Red Sneaker", image: null },
      },
      { start: { position: 12, action: "ignore" }, count: 1 },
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
  const match = await screen.findByText("A-202");
  expect(match.parentElement?.textContent).toBe("Airtable match · A-202 · Red Sneaker");
  expect(match.closest("li")?.textContent?.match(/A-202/g)).toHaveLength(1);
  const reviewFooter = screen.getByRole("button", { name: "Edit" }).closest("footer");
  expect(reviewFooter?.className).toContain("manual-actions-fixed");
  expect(Array.from(reviewFooter!.querySelectorAll("button"), button => button.textContent)).toEqual(["Done", "Edit"]);
  const badges = screen.getByRole("list").querySelectorAll(".manual-photo-badge");
  expect(Array.from(badges, badge => [badge.textContent, badge.getAttribute("data-tone")])).toEqual([
    ["New", "green"], ["Recapture", "blue"], ["Recapture", "blue"], ["Ignore", "neutral"],
  ]);
  expect(screen.queryByText(/^(Ready|Ignored)$/)).toBeNull();

  scrolled.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));

  const problemTile = await screen.findByRole("button", { name: "Photo 5, Recapture group start" });
  await waitFor(() => {
    expect(document.activeElement).toBe(problemTile);
    expect(scrolled).toContain(problemTile);
  });
  expect(problemTile.getAttribute("data-error")).toBe("true");
  expect(problemTile.textContent).toContain("A-999");
  expect(problemTile.title).toContain("Code not found");
  expect(problemTile.closest("li")?.previousElementSibling).toBe(screen.getByText("Code not found"));
  const continuation = screen.getByRole("button", { name: "Photo 6" });
  expect(continuation.querySelector(".manual-photo-badge")).toBeNull();
  expect(continuation.textContent).toBe("");

  const matchTile = screen.getByRole("button", { name: "Photo 9, Recapture group start" });
  expect(matchTile.closest("li")?.className).toBe("manual-dimmed");
  expect(matchTile.textContent).toContain("A-202");
  expect(document.getElementById(matchTile.getAttribute("aria-describedby")!)?.textContent)
    .toContain("A-202 · Red Sneaker");

  const groupingFooter = screen.getByRole("button", { name: "Review" }).closest("footer");
  expect(groupingFooter?.className).toContain("manual-actions-fixed");

  fireEvent.click(matchTile);
  expect(screen.getByRole("dialog", { name: "Photo 9" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close dialog" })).toBeNull();
  expect(screen.getByRole("button", { name: "Recapture" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "New" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("button", { name: "Ignore" }).getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Recapture" }));
  expect(screen.getByText("Airtable match · A-202 · Red Sneaker")).toBeTruthy();

  fireEvent.change(screen.getByRole("textbox", { name: "Existing product code" }), { target: { value: "A-105" } });
  expect(screen.queryByText("Airtable match · A-202 · Red Sneaker")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(matchTile.textContent).toContain("A-105"));
  expect(screen.queryByText(/Red Sneaker/)).toBeNull();
});

it.each([
  { size: 414, left: 224, height: 800, direction: "column" },
  { size: 275, left: 780, height: 800, direction: "column" },
  { size: 414, left: 224, height: 540, direction: "row" },
  { size: 414, left: 642, height: 540, direction: "row-reverse" },
])("enlarges a $size px tile in a $height px window with the menu in $direction layout", async ({ size, left, height, direction }) => {
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("innerHeight", height);
  vi.stubGlobal("fetch", async () => Response.json({
    state: "editing", revision: 0, count: 4, starts: [], groups: null, error: null,
  }));
  render(<ManualUpload id="large-tiles" />);
  const tile = await screen.findByRole("button", { name: "Photo 1" });
  vi.spyOn(tile, "getBoundingClientRect").mockReturnValue(new DOMRect(left, 100, size, size));
  fireEvent.click(tile);
  const menu = screen.getByRole("dialog");
  const preview = menu.querySelector<HTMLElement>(".manual-menu-preview")!;
  const width = parseFloat(preview.style.width);
  expect(width).toBeGreaterThan(size);
  expect(menu.style.flexDirection).toBe(direction);
  expect(parseFloat(menu.style.top) + width).toBeLessThanOrEqual(height - 12);
});

it("keeps the recapture field on the same side as the keyboard pans and resizes the viewport", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    state: "editing", revision: 0, count: 4, starts: [], groups: null, error: null,
  })));
  const view = Object.assign(new EventTarget(), { width: 390, height: 780, offsetTop: 0, offsetLeft: 0 });
  vi.stubGlobal("visualViewport", view);
  render(<ManualUpload id="keyboard" />);
  const tile = await screen.findByRole("button", { name: "Photo 2" });
  const bounds = vi.spyOn(tile, "getBoundingClientRect").mockReturnValue(new DOMRect(135, 190, 120, 120));
  fireEvent.click(tile);
  const menu = screen.getByRole("dialog");
  const photo = menu.querySelector<HTMLElement>(".manual-menu-preview")!;
  expect(photo.contains(screen.getByRole("heading", { name: "Photo 2" }))).toBe(true);
  const panelTop = () => parseFloat(menu.style.top) - view.offsetTop + parseFloat(photo.style.width) + 12;
  const initial = panelTop();
  fireEvent.click(screen.getByRole("button", { name: "Recapture" }));
  const input = screen.getByRole("textbox");
  let panelHeight = 124;
  Object.defineProperty(menu.querySelector(".manual-menu-panel"), "offsetHeight", { get: () => panelHeight });
  bounds.mockReturnValue(new DOMRect(135, 340, 120, 120));
  view.offsetTop = 80;
  view.dispatchEvent(new Event("scroll"));
  expect(panelTop()).toBe(initial);
  for (const height of [570, 460, 390, 460, 570, 780]) {
    view.height = height;
    view.dispatchEvent(new Event("resize"));
    expect(menu.style.flexDirection).toBe("column");
    const top = panelTop();
    expect(top + panelHeight).toBeLessThanOrEqual(height - 12);
    if (height >= 570) expect(top).toBe(initial);
    panelHeight = 147;
    view.dispatchEvent(new Event("resize"));
    expect(panelTop()).toBe(top);
    panelHeight = 124;
    expect(document.activeElement).toBe(input);
  }
});

it("returns from code entry without changing the selected action and restores focus on close", async () => {
  const fetcher = vi.fn(async () => Response.json({
    state: "editing", revision: 1, count: 4, starts: [{ position: 0, action: "ignore" }],
    groups: null, error: null,
  }));
  vi.stubGlobal("fetch", fetcher);
  render(<ManualUpload id="menu" />);
  const tile = await screen.findByRole("button", { name: "Photo 1, Ignore group start" });
  fireEvent.click(tile);
  expect(screen.getByRole("button", { name: "Ignore" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Recapture" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Existing product code" }), { target: { value: "A-123" } });
  const back = screen.getByRole("button", { name: "Back" });
  expect(back.querySelector("svg")).not.toBeNull();
  expect(back.textContent).toBe("");
  fireEvent.click(back);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Ignore" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Return to photos" }));
  await waitFor(() => expect(document.activeElement).toBe(tile));
  expect(tile.hasAttribute("data-previewing")).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("previews the row under the finger and saves only on release inside the photo menu", async ({ onTestFinished }) => {
  const view: ManualBatchView = { state: "editing", revision: 0, count: 4,
    starts: [{ position: 0, action: "ignore" }], groups: null, error: null };
  const saves: ManualStart[][] = [];
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      view.starts = JSON.parse(String(init.body)).starts;
      saves.push(view.starts);
    }
    return Response.json(view);
  });
  render(<ManualUpload id="slide" />);
  fireEvent.click(await screen.findByRole("button", { name: "Photo 1, Ignore group start" }));
  const start = screen.getByRole("button", { name: "Recapture" });
  const next = screen.getByRole("button", { name: "New" });
  const remove = screen.getByRole("button", { name: "Remove start" });
  const rows = [start, next.firstElementChild, remove, document.body];
  // jsdom has no hit testing.
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true, value: (_x: number, y: number) => rows[y] ?? null,
  });
  onTestFinished(() => { Reflect.deleteProperty(document, "elementFromPoint"); });
  const touch = (y: number, end = false) => {
    const point = { clientX: 10, clientY: y };
    return { touches: end ? [] : [point], changedTouches: [point] };
  };

  fireEvent.touchStart(start, touch(0));
  fireEvent.touchMove(start, touch(2));
  expect(remove.hasAttribute("data-highlighted")).toBe(true);
  expect(screen.getByRole("button", { name: "Ignore" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.touchEnd(start, touch(3, true));
  expect(remove.hasAttribute("data-highlighted")).toBe(false);
  fireEvent.touchStart(start, touch(0));
  fireEvent.touchCancel(start);
  expect(saves).toEqual([]);

  fireEvent.touchStart(start, touch(0));
  fireEvent.touchMove(start, touch(1));
  expect(next.hasAttribute("data-highlighted")).toBe(true);
  expect(saves).toEqual([]);
  fireEvent.touchEnd(start, touch(1, true));
  await screen.findByRole("button", { name: "Photo 1, New group start" });
  expect(saves).toEqual([[{ position: 0, action: "new" }]]);
});

it("scrolls from a retry error to a single completion heading with group and photo totals", async () => {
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
  expect(within(alert).getByRole("heading", { name: "Upload paused" })).toBeTruthy();
  expect(within(alert).getByText("Retry to continue from the saved groups.")).toBeTruthy();
  await waitFor(() => expect(scrolled).toContain(alert.closest("header")));

  scrolled.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const completion = await screen.findByRole("status");
  expect(completion.contains(screen.getByRole("heading", { name: "Upload complete" }))).toBe(true);
  expect(completion.textContent).toContain("1 group · 4 photos");
  expect(screen.queryByText("Saved")).toBeNull();
  expect(screen.queryByText("Upload complete.")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  await waitFor(() => expect(scrolled).toContain(completion.closest("header")));
});

it("shows the preparation failure reason once and keeps cancellation reversible until confirmed", async () => {
  const request = vi.fn(async () => Response.json({
    state: "failed", revision: 1, count: 0, starts: [], groups: null, error: "manual_mixed_qr",
  }));
  vi.stubGlobal("fetch", request);
  render(<ManualUpload id="failed-batch" />);
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByRole("heading", { name: "Photo preparation failed" })).toBeTruthy();
  expect(within(alert).getByText(/This batch contains a QR marker/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel batch" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep batch" }));
  expect(screen.getByRole("button", { name: "Cancel batch" })).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
});

it("clears first_photo error once photo 1 starts a group", async () => {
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
  const warning = await screen.findByText("Start a group on photo 1.");
  expect(warning.closest(".manual-review-strip")).toBeTruthy();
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
  await screen.findByRole("heading", { name: "Batch cancelled" });
  expect(screen.getByText("Send /upload in LINE to scan again.")).toBeTruthy();
  expect(cancellations).toEqual([{ action: "cancel", revision: 2, confirmed: true }]);
});

it.each([
  ["preparing", "Preparing photos"],
  ["empty", "No new photos"],
  ["applying", "Saving groups to Airtable"],
] as const)("shows %s in the upload header", async (state, title) => {
  const start = { position: 0, action: "new" };
  const applying = state === "applying";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    state, revision: 1, count: applying ? 4 : 0, error: null,
    starts: applying ? [start] : [], groups: applying ? [{ start, count: 4 }] : null,
  })));
  render(<ManualUpload id="progress-batch" />);
  const heading = await screen.findByRole("heading", { name: title });
  expect(screen.getByRole("status").contains(heading)).toBe(true);
  if (applying) {
    const button = screen.getByRole("button", { name: "Check progress" });
    expect(button.compareDocumentPosition(screen.getByRole("list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

it("uses a singular count for a one-photo batch", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    state: "editing", revision: 0, count: 1, starts: [], groups: null, error: null,
  })));
  render(<ManualUpload id="single-photo" />);
  await screen.findByText("1 photo");
});

it("remembers the upload theme across reloads", async () => {
  vi.stubGlobal("fetch", async () => Response.json({
    state: "editing", revision: 0, count: 4, starts: [], groups: null, error: null,
  }));
  const first = render(<ManualUpload id="theme-test" />);
  await screen.findByText("4 photos");
  fireEvent.click(screen.getByRole("button", { name: "Switch to dark mode" }));
  expect(document.documentElement.dataset.theme).toBe("dark");
  first.unmount();
  render(<ManualUpload id="theme-test" />);
  await screen.findByText("4 photos");
  const toggle = screen.getByRole("button", { name: "Switch to light mode" });
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(toggle);
  expect(document.documentElement.dataset.theme).toBeUndefined();
  localStorage.removeItem("snazzy-upload-theme");
});

it("remembers the photo column count without changing groups and restores Auto", async () => {
  const fetcher = vi.fn(async () => Response.json({
    state: "editing", revision: 0, count: 8, starts: [{ position: 3, action: "new" }], groups: null, error: null,
  }));
  vi.stubGlobal("fetch", fetcher);
  const first = render(<ManualUpload id="grid" />);
  const open = async () => fireEvent.click(await screen.findByRole("button", { name: "Grid options" }));
  const layout = () => screen.getByRole("list").style.gridTemplateColumns;
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "4 columns" }));
  await waitFor(() => expect(layout()).toContain("repeat(4,"));
  expect(screen.getByRole("button", { name: "Photo 4, New group start" })).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
  first.unmount();

  render(<ManualUpload id="next-grid" />);
  await screen.findByRole("list");
  expect(layout()).toContain("repeat(4,");
  await open();
  expect((await screen.findByRole("button", { name: "4 columns" })).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Auto" }));
  await waitFor(() => expect(layout()).toBe(""));
  localStorage.removeItem("snazzy-upload-columns");
});

it("slides up to New from the left column and replaces a start once without opening the tap dialog", async () => {
  const view: ManualBatchView = { state: "editing", revision: 0, count: 4,
    starts: [{ position: 0, action: "ignore" }], groups: null, error: null };
  const saves: ManualStart[][] = [];
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      view.starts = JSON.parse(String(init.body)).starts;
      saves.push(view.starts);
    }
    return Response.json(view);
  });
  render(<ManualUpload id="hold" />);
  const photo = await screen.findByRole("button", { name: /Photo 1,/ });
  photo.setPointerCapture = vi.fn();
  vi.spyOn(photo, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 120, 120));
  const press = { pointerId: 1, isPrimary: true, button: 0, clientX: 60, clientY: 140 };
  fireEvent.pointerDown(photo, press);
  await screen.findByText("Slide to choose");
  const target = { ...press, clientX: 40, clientY: 70 };
  fireEvent.pointerMove(photo, target);
  fireEvent.pointerUp(photo, target);
  fireEvent.click(photo, { detail: 1 });
  await screen.findByRole("button", { name: "Photo 1, New group start" });
  expect(saves).toEqual([[{ position: 0, action: "new" }]]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps left-column actions above the thumb, switches across the row, and cancels on return", async () => {
  const fetcher = vi.fn(async () => Response.json({
    state: "editing", revision: 0, count: 4, starts: [], groups: null, error: null,
  }));
  vi.stubGlobal("fetch", fetcher);
  render(<ManualUpload id="left-column" />);
  const photo = await screen.findByRole("button", { name: "Photo 4" });
  photo.setPointerCapture = vi.fn();
  vi.spyOn(photo, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 180, 130, 130));
  const press = { pointerId: 1, isPrimary: true, button: 0, clientX: 75, clientY: 250 };
  fireEvent.pointerDown(photo, press);
  await screen.findByText("Slide to choose");
  expect(Array.from(document.querySelectorAll(".manual-wheel-item .manual-action-icon"),
    icon => icon.getAttribute("data-action"))).toEqual(["new", "recapture", "ignore"]);
  for (const [clientX, label] of [[40, "New"], [100, "Recapture"], [160, "Ignore"]] as const) {
    fireEvent.pointerMove(photo, { ...press, clientX, clientY: 160 });
    expect(screen.getByText(label)).toBeTruthy();
  }
  fireEvent.pointerMove(photo, press);
  expect(screen.getByText("Slide to choose")).toBeTruthy();
  fireEvent.pointerUp(photo, press);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("anchors side actions to the finger, highlights nearby targets, and cancels on return", async () => {
  const fetcher = vi.fn(async () => Response.json({
    state: "editing", revision: 0, count: 4, starts: [], groups: null, error: null,
  }));
  vi.stubGlobal("fetch", fetcher);
  render(<ManualUpload id="proximity" />);
  const photo = await screen.findByRole("button", { name: "Photo 2" });
  vi.spyOn(photo, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 200, 80, 80));
  photo.setPointerCapture = vi.fn();
  const press = { pointerId: 3, isPrimary: true, button: 0, clientX: 90, clientY: 260 };
  fireEvent.pointerDown(photo, press);
  await screen.findByText("Slide to choose");
  const slide = (dx: number, dy: number) =>
    fireEvent.pointerMove(photo, { ...press, clientX: press.clientX + dx, clientY: press.clientY + dy });

  // The middle action rests 86px away and has a 24px radius.
  slide(32, 0);
  expect(screen.getByText("Slide to choose")).toBeTruthy();
  slide(48, 0);
  expect(screen.getByText("Recapture")).toBeTruthy();
  slide(40, 0);
  expect(screen.getByText("Recapture")).toBeTruthy();
  slide(37, -37);
  expect(screen.getByText("New")).toBeTruthy();
  slide(0, 0);
  expect(screen.getByText("Slide to choose")).toBeTruthy();
  fireEvent.pointerUp(photo, press);
  fireEvent.click(photo, { detail: 1 });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});
