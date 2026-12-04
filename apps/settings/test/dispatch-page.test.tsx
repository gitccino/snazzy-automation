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
    within(screen.getByRole("region", { name: "งานตามวันนัด" })).getByText(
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
it("keeps a card in its confirmed stage until server acknowledgement", async () => {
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
  fireEvent.change(screen.getByRole("combobox", { name: "สถานะ" }), {
    target: { value: "preparing" },
  });
  fireEvent.click(screen.getByRole("button", { name: "บันทึก" }));
  expect(
    document.querySelector('[aria-label="รอเตรียม"]')?.textContent,
  ).toContain("A-TEST-001");
  expect(
    fetcher.mock.calls.find((call) => call[1]?.method === "PATCH")?.[1]?.body,
  ).toBe(JSON.stringify({ version: 1, stage: "preparing" }));
  snapshot = {
    ...snapshot,
    revision: 2,
    jobs: snapshot.jobs.map((job) =>
      job.id === "job-example"
        ? { ...job, stage: "preparing", version: 2 }
        : job,
    ),
  };
  await act(async () => patch.resolve(ok(null)));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(
    within(screen.getByRole("region", { name: "กำลังเตรียม" })).getByText(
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
    within(screen.getByRole("region", { name: "งานตามวันนัด" })).getByText(
      "A-TEST-002",
    ),
  ).toBeTruthy();
  current = { ...current, day: "2040-01-02" };
  await act(async () => stream().revision(current));
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "งานตามวันนัด" })).toBeNull(),
  );
  expect(
    within(screen.getByRole("region", { name: "รอเตรียม" })).getByText(
      "A-TEST-002",
    ),
  ).toBeTruthy();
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
