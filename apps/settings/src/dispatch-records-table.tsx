import "@fontsource-variable/geist";
import { useMemo } from "react";
import { CalendarClock, CircleDot, Hash, Truck, User } from "@keyline-icons/react";
import { Pill, type Column } from "./components/panelo-ui/blocks/tables/two/columns";
import { RecordsTable, type RecordsRequest, type Tone, type View } from "./components/panelo-ui/blocks/tables/two/records-table";
import { stageLabels, stages, type DispatchJob, type DispatchSnapshot } from "./dispatch-model";

const views: View[] = [{ id: "all", label: "รายการทั้งหมด", sort: { column: "recordedAt", dir: "desc" } }];
const tones: Record<DispatchJob["stage"], Tone> = {
  waiting: "neutral", preparing: "orange", ready: "blue", sent: "green",
};
const formatter = new Intl.DateTimeFormat("th-TH", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok",
});
const timeCell = (value: string | null | undefined) => value
  ? <time className="whitespace-nowrap text-sm tabular-nums" dateTime={value}>{formatter.format(new Date(value))}</time>
  : "—";

export default function DispatchRecordsTable({ snapshot, onOpen, onRequest }: {
  snapshot: DispatchSnapshot;
  onOpen: (element: HTMLElement, id: string) => void;
  onRequest: (request: RecordsRequest) => void;
}) {
  const columns = useMemo<Column<DispatchJob>[]>(() => {
    const methods = new Map(snapshot.methods.map((method) => [method.id, method.label]));
    const methodName = (job: DispatchJob) => methods.get(job.methodId) ?? job.methodId;
    return [
      { id: "productId", header: "รหัสสินค้า", icon: Hash, width: 152,
        sortValue: (job) => job.productId,
        cell: (job) => <button type="button" className="block max-w-full truncate text-start font-medium hover:underline focus-visible:underline" data-record-detail
          aria-label={`ดูรายละเอียด ${job.productId}`}
          onClick={(event) => { event.stopPropagation(); onOpen(event.currentTarget, job.id); }}>{job.productId}</button> },
      { id: "methodId", header: "วิธีจัดส่ง", icon: Truck, width: 142,
        sortValue: (job) => job.methodId, text: methodName,
        filter: { options: snapshot.methods.map(({ id, label }) => ({ id, label })), value: (job) => job.methodId },
        cell: (job) => <Pill tone={job.methodId === "messenger" ? "violet" : "neutral"}>{methodName(job)}</Pill> },
      { id: "stage", header: "สถานะ", icon: CircleDot, width: 150,
        sortValue: (job) => job.stage, text: (job) => stageLabels[job.stage],
        filter: { options: stages.map((id) => ({ id, label: stageLabels[id] })), value: (job) => job.stage },
        cell: (job) => <Pill tone={tones[job.stage]}>{stageLabels[job.stage]}</Pill> },
      { id: "scheduledAt", header: "กำหนดส่ง", icon: CalendarClock, width: 168,
        sortValue: (job) => job.scheduledAt, cell: (job) => timeCell(job.scheduledAt) },
      { id: "claimedBy", header: "ผู้รับงาน", icon: User, width: 142,
        sortValue: (job) => job.claimedBy, cell: (job) => <span className="truncate">{job.claimedBy ?? "—"}</span> },
      { id: "completedAt", header: "ส่งเมื่อ", icon: CalendarClock, width: 168,
        sortValue: (job) => job.completedAt ?? null, cell: (job) => timeCell(job.completedAt) },
      { id: "recordedAt", header: "บันทึกเมื่อ", icon: CalendarClock, width: 168,
        sortValue: (job) => job.recordedAt, cell: (job) => timeCell(job.recordedAt) },
    ];
  }, [snapshot.methods, onOpen]);

  return <div className="dispatch-records-frame overflow-hidden rounded-[18px] bg-card ring-1 ring-border/70">
    <RecordsTable title="รายการจัดส่ง" rows={snapshot.jobs} columns={columns} views={views}
      exportName="dispatch-deliveries" server={{ total: snapshot.total ?? 0, page: snapshot.recordsWindow?.page ?? 0, pageSize: snapshot.recordsWindow?.size ?? 20, onRequest }}
      onRowClick={(job, row) => {
        const button = row.querySelector<HTMLButtonElement>("[data-record-detail]");
        if (button) onOpen(button, job.id);
      }} />
  </div>;
}
