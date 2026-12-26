import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ManualBatchView, ManualStart } from "../../../src/import/manual-types";
import { ManualUpload } from "../src/manual-upload";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("edits a boundary, shows a read-only review, and dims unrelated photos on return", async () => {
  const dialog = HTMLDialogElement.prototype;
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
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
