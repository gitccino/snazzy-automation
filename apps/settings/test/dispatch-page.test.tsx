import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DispatchPage } from "../src/dispatch";
import {
  bangkokDay,
  stages,
  type DispatchJob,
  type DispatchSnapshot,
} from "../src/dispatch-model";
class TestStream extends EventTarget {
  static instances: TestStream[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor() {
    super();
    TestStream.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  open() {
    if (!this.closed) this.onopen?.();
  }
  revision(value: Pick<DispatchSnapshot, "revision" | "day" | "scope">) {
    if (!this.closed)
      this.dispatchEvent(
        new MessageEvent("revision", { data: JSON.stringify(value) }),
      );
  }
  fail() {
    this.onerror?.();
  }
}
function sample(): DispatchSnapshot {
  const now = new Date();
  const job: DispatchJob = {
    id: "job-example",
    productId: "A-TEST-001",
    methodId: "jt",
    stage: "waiting",
    submitter: "พนักงานตัวอย่าง",
    scheduledAt: null,
    recordedAt: now.toISOString(),
    claimedBy: null,
    version: 1,
  };
  return {
    scope: "example-scope",
    revision: 1,
    day: bangkokDay(),
    methods: [
      { id: "jt", label: "J&T" },
      { id: "ems", label: "EMS" },
      { id: "messenger", label: "แมสเซนเจอร์" },
    ],
    jobs: [
      job,
      {
        ...job,
        id: "job-future",
        productId: "A-TEST-002",
        scheduledAt: new Date(now.getTime() + 86_400_000).toISOString(),
      },
    ],
  };
}
function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("Not initialized");
  };
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function ok(value: unknown) {
  return Response.json({ ok: true, value });
}
function stream() {
  const value = TestStream.instances.at(-1);
  if (!value) throw new Error("Missing stream");
  return value;
}
async function connect(snapshot: DispatchSnapshot) {
  await act(async () => {
    stream().open();
    stream().revision(snapshot);
  });
  await screen.findByRole("button", { name: "ดูรายละเอียด A-TEST-001" });
}
beforeEach(() => {
  TestStream.instances = [];
  vi.stubGlobal("EventSource", TestStream);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("switches the board and job dialog theme and remembers the choice", async () => {
  const snapshot = sample();
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    ok(url === "/api/dispatch" ? snapshot : { ...snapshot.jobs[0], originalText: null }),
  ));
  localStorage.removeItem("snazzy-dispatch-theme");
  try {
    const first = render(<DispatchPage />);
    await connect(snapshot);
    fireEvent.click(screen.getByRole("button", { name: "เปลี่ยนเป็นโหมดสว่าง" }));
    expect(screen.getByRole("main").getAttribute("data-dispatch-theme")).toBe("light");
    fireEvent.click(screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }));
    expect((await screen.findByRole("dialog")).getAttribute("data-dispatch-theme")).toBe("light");
    first.unmount();

    render(<DispatchPage />);
    await connect(snapshot);
    expect(screen.getByRole("main").getAttribute("data-dispatch-theme")).toBe("light");
    fireEvent.click(screen.getByRole("button", { name: "เปลี่ยนเป็นโหมดมืด" }));
    expect(screen.getByRole("main").getAttribute("data-dispatch-theme")).toBe("dark");
  } finally {
    localStorage.removeItem("snazzy-dispatch-theme");
  }
});

it("requires a live stream signal and verified snapshot before showing interactive jobs", async () => {
  const snapshot = sample();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ok(snapshot)),
  );
  render(<DispatchPage />);
  await act(async () => {});
  expect(screen.getByRole("status").textContent).toContain("กำลังเชื่อมต่อใหม่");
  expect(
    screen.getByRole("status").classList.contains("dispatch-has-board"),
  ).toBe(false);
  await act(async () => stream().open());
  expect(
    screen.queryByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  ).toBeNull();
  await act(async () => stream().revision(snapshot));
  await screen.findByRole("button", { name: "ดูรายละเอียด A-TEST-001" });
  expect(
    within(screen.getByRole("region", { name: "รอเตรียม" })).getByText(
      "A-TEST-001",
    ),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("region", { name: "พรุ่งนี้" })).getByText(
      "A-TEST-002",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("ข้อความต้นฉบับจาก LINE")).toBeNull();
});
it("blocks stale cards immediately on stream failure and preserves the blurred board", async () => {
  const snapshot = sample();
  const fetcher = vi.fn(async () => ok(snapshot));
  vi.stubGlobal("fetch", fetcher);
  render(<DispatchPage />);
  await connect(snapshot);
  const card = screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" });
  act(() => stream().fail());
  expect(
    screen.getByRole("status").classList.contains("dispatch-has-board"),
  ).toBe(true);
  expect(card.hasAttribute("disabled")).toBe(true);
  const calls = fetcher.mock.calls.length;
  fireEvent.click(card);
  expect(fetcher.mock.calls.length).toBe(calls);
});
it("ignores older snapshots that complete after a newer revision", async () => {
  const initial = sample();
  let response: Promise<Response> | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => response ?? Promise.resolve(ok(initial))),
  );
  render(<DispatchPage />);
  await connect(initial);
  const older = deferred<Response>();
  response = older.promise;
  act(() => stream().revision({ ...initial, revision: 2 }));
  const newer = deferred<Response>();
  response = newer.promise;
  act(() => stream().revision({ ...initial, revision: 3 }));
  const latest = {
    ...initial,
    revision: 3,
    jobs: initial.jobs.map((job) => ({
      ...job,
      productId: job.id === "job-example" ? "A-NEWEST" : job.productId,
    })),
  };
  await act(async () => newer.resolve(ok(latest)));
  await screen.findByRole("button", { name: "ดูรายละเอียด A-NEWEST" });
  await act(async () => older.resolve(ok({ ...initial, revision: 2 })));
  expect(
    screen.queryByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: "ดูรายละเอียด A-NEWEST" }),
  ).toBeTruthy();
});
it("revalidates a changed access scope even when the revision is lower", async () => {
  const snapshot = sample();
  let current = snapshot;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ok(current)),
  );
  render(<DispatchPage />);
  await connect(snapshot);
  current = { ...snapshot, scope: "changed-scope", revision: 0, jobs: [] };
  await act(async () => stream().revision(current));
  await waitFor(() => expect(screen.queryByText("กำลังเชื่อมต่อใหม่")).toBeNull());
  expect(screen.queryByText("A-TEST-001")).toBeNull();
});
it("moves directly to sent from the edit menu after server acknowledgement", async () => {
  let snapshot = sample();
  const patch = deferred<Response>();
  const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
    init?.method === "PATCH"
      ? patch.promise
      : ok(
          url === "/api/dispatch"
            ? snapshot
            : { ...snapshot.jobs[0], originalText: "ข้อความทดสอบสมมติ" },
        ),
  );
  vi.stubGlobal("fetch", fetcher);
  render(<DispatchPage />);
  await connect(snapshot);
  fireEvent.click(
    screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  );
  await screen.findByText("ข้อความทดสอบสมมติ");
  fireEvent.click(screen.getByRole("button", { name: "แก้ไข" }));
  const status = screen.getByRole("combobox", { name: "สถานะ" });
  expect(within(status).getByRole("option", { name: "ส่งแล้ว" })).toBeTruthy();
  fireEvent.change(status, {
    target: { value: "sent" },
  });
  fireEvent.click(screen.getByRole("button", { name: "บันทึก" }));
  expect(
    document.querySelector('[aria-label="รอเตรียม"]')?.textContent,
  ).toContain("A-TEST-001");
  expect(
    fetcher.mock.calls.find((call) => call[1]?.method === "PATCH")?.[1]?.body,
  ).toBe(JSON.stringify({ version: 1, stage: "sent" }));
  snapshot = {
    ...snapshot,
    revision: 2,
    jobs: snapshot.jobs.map((job) =>
      job.id === "job-example"
        ? { ...job, stage: "sent", version: 2 }
        : job,
    ),
  };
  await act(async () => patch.resolve(ok(null)));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(
    within(screen.getByRole("region", { name: "ส่งแล้ว" })).getByText(
      "A-TEST-001",
    ),
  ).toBeTruthy();
});
it("preserves a draft and blocks saving after another staff member changes the job", async () => {
  let snapshot = sample();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      ok(
        url === "/api/dispatch"
          ? snapshot
          : { ...snapshot.jobs[0], originalText: null },
      ),
    ),
  );
  render(<DispatchPage />);
  await connect(snapshot);
  fireEvent.click(
    screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "แก้ไข" }));
  fireEvent.change(screen.getByRole("combobox", { name: "วิธีจัดส่ง" }), {
    target: { value: "ems" },
  });
  snapshot = {
    ...snapshot,
    revision: 2,
    jobs: snapshot.jobs.map((job) => ({ ...job, version: 2 })),
  };
  await act(async () => stream().revision(snapshot));
  await screen.findByRole("button", { name: "โหลดข้อมูลล่าสุด" });
  expect(
    screen.getByRole("button", { name: "บันทึก" }).hasAttribute("disabled"),
  ).toBe(true);
  const methodSelect = screen.getByRole("combobox", { name: "วิธีจัดส่ง" });
  expect(methodSelect instanceof HTMLSelectElement && methodSelect.value).toBe(
    "ems",
  );
});
it("expires silent streams and revalidates after page wake", async () => {
  const snapshot = sample();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ok(snapshot)),
  );
  vi.useFakeTimers();
  render(<DispatchPage />);
  await act(async () => {
    stream().open();
    stream().revision(snapshot);
  });
  expect(
    screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  ).toBeTruthy();
  await act(async () => {
    vi.advanceTimersByTime(4000);
  });
  expect(TestStream.instances.length).toBe(2);
  expect(screen.getByRole("status").textContent).toContain("กำลังเชื่อมต่อใหม่");
  await act(async () => {
    stream().open();
    stream().revision(snapshot);
  });
  expect(
    screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  ).toBeTruthy();
  act(() => window.dispatchEvent(new Event("pageshow")));
  expect(screen.getByRole("status").textContent).toContain("กำลังเชื่อมต่อใหม่");
});
it("uses the server Bangkok day despite device clock skew and follows midnight signals", async () => {
  const snapshot = sample();
  let current: DispatchSnapshot = {
    ...snapshot,
    day: "2040-01-01",
    jobs: [
      snapshot.jobs[0],
      { ...snapshot.jobs[0], id: "sent", productId: "SENT-TODAY", stage: "sent", scheduledAt: "2040-01-03T10:00:00+07:00" },
      { ...snapshot.jobs[1], scheduledAt: "2040-01-02T10:00:00+07:00" },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ok(current)),
  );
  render(<DispatchPage />);
  await connect(current);
  expect(
    within(screen.getByRole("region", { name: "พรุ่งนี้" })).getByText(
      "A-TEST-002",
    ),
  ).toBeTruthy();
  const sent = within(screen.getByRole("region", { name: "ส่งแล้ว" }));
  const card = sent.getByRole("button", { name: "ดูรายละเอียด SENT-TODAY", description: "กำหนดส่ง 3 ม.ค. · 10:00" });
  expect(card.querySelector("time")?.getAttribute("datetime")).toBe("2040-01-03T10:00:00+07:00");
  current = { ...current, day: "2040-01-02", jobs: current.jobs.filter((job) => job.stage !== "sent") };
  await act(async () => stream().revision(current));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "พรุ่งนี้" })).toBeNull(),
  );
  expect(sent.queryByText("SENT-TODAY")).toBeNull();
  expect(
    within(screen.getByRole("region", { name: "รอเตรียม" })).getByText(
      "A-TEST-002",
    ),
  ).toBeTruthy();
});

it("groups waiting work by its effective Bangkok date and keeps tomorrow for planning", async () => {
  const initial = sample();
  const job = (id: string, recordedAt: string, scheduledAt: string | null = null): DispatchJob => ({
    ...initial.jobs[0], id, productId: id, recordedAt, scheduledAt,
  });
  const snapshot: DispatchSnapshot = {
    ...initial,
    day: "2026-12-08",
    jobs: [
      job("OLDER", "2026-12-06T16:59:00Z"),
      job("YESTERDAY", "2026-12-04T00:00:00Z", "2026-12-07T16:59:00Z"),
      job("A-TEST-001", "2026-12-07T17:00:00Z"),
      job("TODAY-SCHEDULED", "2026-12-04T00:00:00Z", "2026-12-08T07:00:00Z"),
      job("TOMORROW", "2026-12-08T00:00:00Z", "2026-12-08T17:00:00Z"),
      job("LATER", "2026-12-08T00:00:00Z", "2026-12-09T17:00:00Z"),
      { ...job("FUTURE-PREPARING", "2026-12-08T00:00:00Z", "2026-12-08T17:00:00Z"), stage: "preparing" },
    ],
  };
  const fetcher = vi.fn(async (url: string) => ok(url === "/api/dispatch"
    ? snapshot
    : { ...snapshot.jobs.find((value) => url.endsWith(value.id)), originalText: null }));
  vi.stubGlobal("fetch", fetcher);
  render(<DispatchPage />);
  await connect(snapshot);

  const waiting = screen.getByRole("region", { name: "รอเตรียม" });
  expect(within(waiting).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent))
    .toEqual(["วันนี้", "เมื่อวาน", "ค้างจากวันก่อน", "พรุ่งนี้"]);
  expect(within(waiting).getAllByRole("button").map((button) => button.getAttribute("aria-label")))
    .toEqual(["ดูรายละเอียด A-TEST-001", "ดูรายละเอียด TODAY-SCHEDULED", "ดูรายละเอียด YESTERDAY", "ดูรายละเอียด OLDER", "ดูรายละเอียด TOMORROW"]);
  expect(within(waiting).getByRole("heading", { level: 2 }).textContent).toBe("รอเตรียม5");
  expect(screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }).getAttribute("aria-keyshortcuts")).toBe("Space");
  const tomorrow = within(waiting).getByRole("region", { name: "พรุ่งนี้" });
  const planningCard = within(tomorrow).getByRole("button", { name: "ดูรายละเอียด TOMORROW" });
  expect(planningCard.hasAttribute("aria-keyshortcuts")).toBe(false);
  const scheduled = screen.getByRole("region", { name: "งานตามวันนัด" });
  expect(within(scheduled).getAllByRole("button").map((button) => button.getAttribute("aria-label")))
    .toEqual(["ดูรายละเอียด LATER", "ดูรายละเอียด FUTURE-PREPARING"]);
  fireEvent.click(planningCard);
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(fetcher.mock.calls.some(([url]) => url.endsWith("TOMORROW"))).toBe(true);
});

it("shows the compact effective date and accessible timestamp meaning in every stage", async () => {
  const initial = sample();
  const snapshot: DispatchSnapshot = {
    ...initial,
    day: "2026-12-08",
    jobs: stages.flatMap((stage, index) => {
      const base = { ...initial.jobs[0], stage, recordedAt: "2026-12-07T17:00:00Z" };
      return [
        { ...base, id: `recorded-${stage}`, productId: index === 0 ? "A-TEST-001" : `RECORDED-${stage}` },
        { ...base, id: `scheduled-${stage}`, productId: `SCHEDULED-${stage}`, scheduledAt: "2026-12-08T07:00:00Z" },
      ];
    }),
  };
  vi.stubGlobal("fetch", vi.fn(async () => ok(snapshot)));
  render(<DispatchPage />);
  await connect(snapshot);
  for (const job of snapshot.jobs) {
    const description = job.scheduledAt ? "กำหนดส่ง 8 ธ.ค. · 14:00" : "บันทึกเมื่อ 8 ธ.ค. · 00:00";
    const card = screen.getByRole("button", { name: `ดูรายละเอียด ${job.productId}`, description });
    const time = card.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe(job.scheduledAt ?? job.recordedAt);
    expect(time?.textContent).toBe(job.scheduledAt ? "8 ธ.ค. · 14:00" : "8 ธ.ค. · 00:00");
  }
});

it("moves waiting date groups at the server midnight signal without changing dates or saving", async () => {
  const initial = sample();
  let snapshot: DispatchSnapshot = {
    ...initial,
    day: "2026-12-31",
    jobs: [
      { ...initial.jobs[0], recordedAt: "2026-12-30T17:00:00Z" },
      { ...initial.jobs[0], id: "new-year", productId: "NEW-YEAR", recordedAt: "2026-12-01T00:00:00Z", scheduledAt: "2026-12-31T17:00:00Z" },
    ],
  };
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => ok(snapshot));
  vi.stubGlobal("fetch", fetcher);
  render(<DispatchPage />);
  await connect(snapshot);
  expect(within(screen.getByRole("region", { name: "พรุ่งนี้" })).getByText("NEW-YEAR")).toBeTruthy();
  snapshot = { ...snapshot, day: "2027-01-01" };
  await act(async () => stream().revision(snapshot));
  await waitFor(() => expect(screen.queryByRole("region", { name: "พรุ่งนี้" })).toBeNull());
  const waiting = screen.getByRole("region", { name: "รอเตรียม" });
  expect(within(waiting).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["วันนี้", "เมื่อวาน"]);
  expect(within(waiting).getAllByRole("button").map((button) => button.getAttribute("aria-label")))
    .toEqual(["ดูรายละเอียด NEW-YEAR", "ดูรายละเอียด A-TEST-001"]);
  expect(screen.getByRole("button", { name: "ดูรายละเอียด NEW-YEAR" }).querySelector("time")?.getAttribute("datetime"))
    .toBe("2026-12-31T17:00:00Z");
  expect(fetcher.mock.calls.every((call) => !call[1]?.method || call[1]?.method === "GET")).toBe(true);
});

it("omits empty current headings and empty copy when waiting only has tomorrow work", async () => {
  const initial = sample();
  const snapshot = {
    ...initial,
    day: "2026-12-08",
    jobs: [{ ...initial.jobs[0], scheduledAt: "2026-12-09T07:00:00Z" }],
  };
  vi.stubGlobal("fetch", vi.fn(async () => ok(snapshot)));
  render(<DispatchPage />);
  await connect(snapshot);
  const waiting = screen.getByRole("region", { name: "รอเตรียม" });
  expect(within(waiting).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["พรุ่งนี้"]);
  expect(within(waiting).queryByText("ยังไม่มีงาน")).toBeNull();
  expect(within(waiting).getByRole("heading", { level: 2 }).textContent).toBe("รอเตรียม1");
});

it("rejects details from a previous access scope after reconnect verification", async () => {
  let current = sample();
  const oldDetail = deferred<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === "/api/dispatch" ? ok(current) : oldDetail.promise,
    ),
  );
  render(<DispatchPage />);
  await connect(current);
  fireEvent.click(
    screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  );
  current = { ...current, scope: "changed-scope" };
  await act(async () => stream().revision(current));
  await act(async () =>
    oldDetail.resolve(
      ok({ ...current.jobs[0], originalText: "ข้อความจากขอบเขตเดิม" }),
    ),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByText("ข้อความจากขอบเขตเดิม")).toBeNull();
});
it("does not restart a slow snapshot for duplicate heartbeat cursors", async () => {
  const snapshot = sample();
  const pending = deferred<boolean>();
  const fetcher = vi.fn(async () => {
    await pending.promise;
    return ok(snapshot);
  });
  vi.stubGlobal("fetch", fetcher);
  render(<DispatchPage />);
  act(() => {
    stream().open();
    stream().revision(snapshot);
  });
  const requests = fetcher.mock.calls.length;
  act(() => {
    stream().revision(snapshot);
    stream().revision(snapshot);
  });
  expect(fetcher.mock.calls.length).toBe(requests);
  await act(async () => pending.resolve(true));
  expect(
    screen.getByRole("button", { name: "ดูรายละเอียด A-TEST-001" }),
  ).toBeTruthy();
});
