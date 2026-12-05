import { expect, it, vi } from "vitest";
import { createMessengerAirtable } from "../../src/messenger/airtable";
import { connection, delivery, input, record } from "./fixtures";
it("reads every Airtable page including Done rows", async () => {
  const done = {
    ...delivery,
    id: "d2",
    recordId: "r2",
    productId: "A-10",
    status: "Done" as const,
    completedAt: "2026-11-14T03:00:00Z",
    completedByUserId: "book",
    completedByName: "Book",
  };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ records: [record()], offset: "page2" }),
    )
    .mockResolvedValueOnce(Response.json({ records: [record(done)] }));
  const rows = await createMessengerAirtable({
    connection,
    token: "secret",
    fetch: fetcher,
  }).list("C1", "2026-11-14");
  expect(rows.map((d) => d.status)).toEqual(["Pending", "Done"]);
  expect(String(fetcher.mock.calls[1]![0])).toContain("offset=page2");
});
it("rejects duplicate product IDs instead of selecting the first", async () => {
  const api = createMessengerAirtable({
    connection,
    token: "secret",
    fetch: async () =>
      Response.json({
        records: [
          { id: "a", fields: {} },
          { id: "b", fields: {} },
        ],
      }),
  });
  await expect(api.findProduct("A-2")).rejects.toThrow();
});
it("rejects repeated offsets, invalid fields and incomplete reads", async () => {
  for (const body of [
    { records: [record()], offset: "loop" },
    { records: [{ id: "x", fields: {} }] },
  ]) {
    const api = createMessengerAirtable({
      connection,
      token: "secret",
      fetch: async () => Response.json(body),
    });
    await expect(api.list("C1", "2026-11-14")).rejects.toThrow();
  }
  const api = createMessengerAirtable({
    connection,
    token: "secret",
    fetch: async () => new Response("private provider detail", { status: 500 }),
  });
  await expect(api.list("C1", "2026-11-14")).rejects.toThrow(
    "Airtable messenger request failed",
  );
});
it("sends only delivery fields and completes without touching inventory", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const fields = JSON.parse(String(init?.body)).fields;
    return Response.json({
      ...record(),
      fields: { ...record().fields, ...fields },
    });
  });
  const api = createMessengerAirtable({
    connection,
    token: "secret",
    fetch: fetcher,
  });
  await api.create(input);
  await api.complete("rec1", {
    at: "2026-11-14T04:00:00Z",
    userId: "book",
    name: "Book",
  });
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body)).fields).toEqual({
    Status: "Done",
    "Completed At": "2026-11-14T04:00:00Z",
    "Completed By User ID": "book",
    "Completed By Name": "Book",
  });
  expect(String(fetcher.mock.calls[0]![1]!.body)).not.toMatch(
    /Inventory Status|Sold Price/,
  );
});
it("escapes formula literals and accepts manual Done without completion metadata", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL) =>
    Response.json({ records: [] }),
  );
  await createMessengerAirtable({
    connection,
    token: "s",
    fetch: fetcher,
  }).findBySourceEvent("e'\\x");
  expect(
    new URL(String(fetcher.mock.calls[0]![0])).searchParams.get(
      "filterByFormula",
    ),
  ).toBe("{Source Event ID}='e\\'\\\\x'");
  const api = createMessengerAirtable({
    connection,
    token: "s",
    fetch: async () => Response.json(record({ ...delivery, status: "Done" })),
  });
  await expect(api.get("rec1")).resolves.toMatchObject({
    status: "Done",
    completedAt: null,
    completedByUserId: null,
    completedByName: null,
  });
});

it("lists allowed groups across dates with paginated scope and per-group/day uniqueness", async () => {
  const other = { ...delivery, id: "d2", recordId: "r2", sourceGroupId: "C2" };
  const future = { ...delivery, id: "d3", recordId: "r3", scheduledAt: "2026-11-15T02:00:00Z" };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({records:[record(),record(other)],offset:"next"})).mockResolvedValueOnce(Response.json({records:[record(future)]}));
  const api = createMessengerAirtable({connection,token:"s",fetch:fetcher});
  expect(await api.listOverview(["C1", "C2"], "2026-11-14")).toHaveLength(3);
  const formula = new URL(String(fetcher.mock.calls[0]![0])).searchParams.get("filterByFormula")!;
  expect(formula).toContain("OR({Source Group ID}='C1',{Source Group ID}='C2')");
  expect(formula).toContain("{Status}='Pending'");
  expect(formula).toContain("2026-11-15T00:00:00+07:00");
});
it.each([
  {...delivery,sourceGroupId:"removed"},
  {...delivery,status:"Done" as const,scheduledAt:"2026-11-15T02:00:00Z"},
])("rejects overview rows outside the requested scope", async d => {
  const api = createMessengerAirtable({connection,token:"s",fetch:async()=>Response.json({records:[record(d)]})});
  await expect(api.listOverview(["C1"],"2026-11-14")).rejects.toThrow("scope");
});
it("rejects duplicate identities and duplicate product/group/day combinations", async () => {
  for(const d of [{...delivery,recordId:"r2"},{...delivery,id:"other",recordId:"r2"}]) {
    const api=createMessengerAirtable({connection,token:"s",fetch:async()=>Response.json({records:[record(),record(d)]})});
    await expect(api.listOverview(["C1"],"2026-11-14")).rejects.toThrow("Duplicate");
  }
});
