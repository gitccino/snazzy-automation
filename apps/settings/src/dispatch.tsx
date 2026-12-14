import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import {
  AlertCircleIcon,
  Calendar03Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  GripVerticalIcon,
  HistoryIcon,
  Moon02Icon,
  PackageIcon,
  SaveIcon,
  Sun01Icon,
  TruckIcon,
  User02Icon,
} from "@hugeicons/core-free-icons";
import {
  Kanban,
  KanbanBoard,
  KanbanColumn,
  KanbanColumnContent,
  KanbanItem,
  KanbanItemHandle,
  KanbanOverlay,
} from "./components/reui/kanban";
import { fromBangkok, toBangkok } from "./fields";
import {
  clockTime,
  dateLabel,
  groupWaitingJobs,
  jobDateTimeLabel,
  jobIsFuture,
  jobTimestamp,
  stages,
  stageLabels,
  type DispatchDetail,
  type DispatchJob,
  type DispatchSnapshot,
  type JobPatch,
  type Stage,
} from "./dispatch-model";
import { dispatchRecordsEndpoint, recordsEndpoint } from "./dispatch-records-query";
import type { RecordsRequest } from "./components/panelo-ui/blocks/tables/two/records-table";
import { useDispatch } from "./use-dispatch";
import "./dispatch.css";

const DispatchRecordsTable = lazy(() => import("./dispatch-records-table"));

const dispatchThemeKey = "snazzy-dispatch-theme";
const stageIcons = {
  waiting: Clock01Icon,
  preparing: PackageIcon,
  ready: TruckIcon,
  sent: CheckmarkCircle02Icon,
} satisfies Record<Stage, typeof Clock01Icon>;
const waitingDateIcons = {
  today: null,
  yesterday: HistoryIcon,
  older: AlertCircleIcon,
} satisfies Record<ReturnType<typeof groupWaitingJobs>["current"][number]["id"], typeof Clock01Icon | null>;

function BoardIcon({ icon }: { icon: typeof Clock01Icon }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      {icon.map(([Tag, { key, ...attributes }]) => <Tag key={key} {...attributes} />)}
    </svg>
  );
}

function getDispatchTheme(): "light" | "dark" {
  try {
    return localStorage.getItem(dispatchThemeKey) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function DispatchSelect(props: React.ComponentPropsWithoutRef<"select">) {
  return (
    <span className="dispatch-select">
      <select {...props} />
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
  );
}

function Save01() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {SaveIcon.map(([Tag, { key, ...attributes }]) => <Tag key={key} {...attributes} />)}
    </svg>
  );
}
function Calendar03() {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M16 2v4M8 2v4M3 10h18M13 4h-2c-3.771 0-5.657 0-6.828 1.172C3 6.343 3 8.229 3 12v2c0 3.771 0 5.657 1.172 6.828C5.343 22 7.229 22 11 22h2c3.771 0 5.657 0 6.828-1.172C21 19.657 21 17.771 21 14v-2c0-3.771 0-5.657-1.172-6.828C18.657 4 16.771 4 13 4Z" />
      <path
        d="M7.5 14h.01M12 14h.01M16.5 14h.01M7.5 18h.01M12 18h.01"
        strokeWidth="2"
      />
    </svg>
  );
}
function WifiOff01() {
  return (
    <svg
      aria-hidden="true"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M8.5 14.5c1.121-1.106 2.464-1.613 4-1.479M18.5 11.5c-1.493-1.321-3.215-2.226-5-2.5M5.5 11.5C6.593 10.589 7.778 9.913 9 9.5M22 8.5C18.072 5.183 13.736 3.929 9.5 4.738M2 8.5C3.224 7.466 4.5 6.5 5.5 6M2 2l20 20" />
      <circle cx="12" cy="18" r="1.5" />
    </svg>
  );
}
function methodBadge(methodId: string, methods: DispatchSnapshot["methods"]) {
  const label =
    methods.find((method) => method.id === methodId)?.label ?? methodId;
  const badgeClass = methodId === "messenger" || methodId === "pickup"
    ? `dispatch-badge dispatch-badge-${methodId}`
    : "dispatch-badge";
  const shortLabel = methodId === "messenger" ? "Mess"
    : methodId === "jt" ? "J&T"
    : methodId === "ems" ? "EMS"
    : label;
  return (
    <span className={badgeClass}>{shortLabel}</span>
  );
}
function JobCardContent({ job, snapshot, sortable = false }: { job: DispatchJob; snapshot: DispatchSnapshot; sortable?: boolean }) {
  const timestampLabel = jobDateTimeLabel(job);
  const timestampDescription = `${job.scheduledAt ? "กำหนดส่ง" : "บันทึกเมื่อ"} ${timestampLabel}`;
  return (
    <>
      <span className="dispatch-card-top">
        {methodBadge(job.methodId, snapshot.methods)}
        {sortable && <span className="dispatch-card-grip"><BoardIcon icon={GripVerticalIcon} /></span>}
      </span>
      <strong>{job.productId}</strong>
      <span className="dispatch-card-bottom">
        {job.submitter.trim() && (
          <span className="dispatch-submitter">
            <BoardIcon icon={User02Icon} />
            <span>{job.submitter}</span>
          </span>
        )}
        <span id={`dispatch-time-${job.id}`} className="sr-only">{timestampDescription}</span>
        <time dateTime={jobTimestamp(job)}>
          {job.scheduledAt ? <Calendar03 /> : <Save01 />}
          {timestampLabel}
        </time>
      </span>
    </>
  );
}

const jobId = (job: DispatchJob) => job.id;

type DraggedJob = Pick<DispatchJob, "id" | "version" | "stage"> & {
  scope: string;
  day: string;
};

type BoardOrder = { scope: string; day: string; ids: Record<string, string[]> };
type PendingDrop = DraggedJob & { destination: Stage };

type Selection =
  | { kind: "loading"; id: string; scope: string }
  | { kind: "detail"; job: DispatchDetail; scope: string }
  | {
      kind: "editing";
      job: DispatchDetail;
      scope: string;
      stage: Stage;
      methodId: string;
      scheduledAt: string;
    };

export function DispatchPage({ records = false }: { records?: boolean }) {
  const [endpoint, setEndpoint] = useState(records ? dispatchRecordsEndpoint : "/api/dispatch");
  const requestRecords = useCallback((next: RecordsRequest) => setEndpoint(recordsEndpoint(next)), []);
  const api = useDispatch(endpoint);
  const [theme, setTheme] = useState(getDispatchTheme);
  useEffect(() => {
    if (!records) return;
    const root = document.documentElement;
    root.dataset.paneloRecords = theme;
    root.classList.toggle("dark", theme === "dark");
    return () => {
      delete root.dataset.paneloRecords;
      root.classList.remove("dark");
    };
  }, [records, theme]);
  const nextTheme = theme === "dark" ? "light" : "dark";
  const themeLabel = nextTheme === "light" ? "เปลี่ยนเป็นโหมดสว่าง" : "เปลี่ยนเป็นโหมดมืด";
  const themeIcon = nextTheme === "light" ? Sun01Icon : Moon02Icon;
  const toggleTheme = () => {
    setTheme(nextTheme);
    try {
      localStorage.setItem(dispatchThemeKey, nextTheme);
    } catch {
      // The current tab can still switch themes.
    }
  };
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [dragged, setDragged] = useState<DraggedJob | null>(null);
  const [previewColumns, setPreviewColumns] = useState<Record<string, DispatchJob[]> | null>(null);
  const [boardOrder, setBoardOrder] = useState<BoardOrder | null>(null);
  const [pendingDrop, setPendingDrop] = useState<PendingDrop | null>(null);
  const [mobileStage, setMobileStage] = useState<Stage>("waiting");
  const boardRef = useRef<HTMLDivElement | null>(null);
  const selectStage = (stage: Stage) => {
    setMobileStage(stage);
    const board = boardRef.current;
    const column = board?.querySelector<HTMLElement>(`[data-dispatch-stage="${stage}"]`);
    if (board && column) {
      const left = column.getBoundingClientRect().left - board.getBoundingClientRect().left + board.scrollLeft;
      board.scrollTo({ left, behavior: "instant" });
    }
  };
  const syncMobileStage = (event: React.UIEvent<HTMLDivElement>) => {
    const board = event.currentTarget;
    if (board.scrollWidth <= board.clientWidth) return;
    const boardLeft = board.getBoundingClientRect().left;
    const nearest = stages.reduce((closest, stage) => {
      const column = board.querySelector<HTMLElement>(`[data-dispatch-stage="${stage}"]`);
      const distance = column ? Math.abs(column.getBoundingClientRect().left - boardLeft) : Infinity;
      return distance < closest.distance ? { stage, distance } : closest;
    }, { stage: mobileStage, distance: Infinity });
    setMobileStage(nearest.stage);
  };
  const request = useRef(0);
  const latestSnapshot = useRef(api.snapshot);
  latestSnapshot.current = api.snapshot;
  const trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    document.documentElement.lang = "th";
    const title = document.title;
    document.title = "งานจัดส่ง · Snazzy";
    return () => {
      document.documentElement.lang = "en";
      document.title = title;
    };
  }, []);
  const openDetail = async (id: string) => {
    if (!api.isReady() || !api.snapshot) return;
    const scope = api.snapshot.scope;
    const token = ++request.current;
    setNotice("");
    setSelection({ kind: "loading", id, scope });
    try {
      const job = await api.detail(id);
      if (token !== request.current) return;
      const latest = latestSnapshot.current?.jobs.find(
        (value) => value.id === id,
      );
      if (
        latestSnapshot.current?.scope !== scope ||
        !latest ||
        latest.version !== job.version
      ) {
        setNotice("งานนี้มีการเปลี่ยนแปลงแล้ว กรุณาโหลดข้อมูลล่าสุด");
        setSelection(null);
        return;
      }
      setSelection({ kind: "detail", job, scope });
    } catch (cause) {
      if (token !== request.current) return;
      setNotice(
        cause instanceof Error ? cause.message : "ไม่สามารถโหลดรายละเอียดได้",
      );
      setSelection(null);
    }
  };
  const save = async (job: DispatchJob, patch: JobPatch, keepBoard = false) => {
    if (!api.isReady() || busy) return false;
    setBusy(true);
    setNotice("");
    try {
      await api.update(job.id, patch, keepBoard);
      ++request.current;
      setSelection(null);
      return true;
    } catch (cause) {
      setNotice(
        cause instanceof Error ? cause.message : "ไม่สามารถบันทึกได้ กรุณาลองอีกครั้ง",
      );
      return false;
    } finally {
      setBusy(false);
    }
  };
  const selectedJob =
    selection && selection.kind !== "loading" ? selection.job : null;
  const currentJob = api.snapshot?.jobs.find(
    (job) => job.id === selectedJob?.id,
  );
  const stale =
    !!selectedJob &&
    (!currentJob ||
      currentJob.version !== selectedJob.version ||
      selection?.scope !== api.snapshot?.scope);
  const disabled = !api.connected || busy;
  const snapshot = api.snapshot;
  const activeOrder = snapshot && boardOrder?.scope === snapshot.scope && boardOrder.day === snapshot.day
    ? boardOrder.ids
    : null;
  const waitingGroups = snapshot
    ? groupWaitingJobs(snapshot.jobs.filter((job) => job.stage === "waiting"), snapshot.day)
    : null;
  const currentJobs = [
    ...(waitingGroups?.current.flatMap((group) => group.jobs) ?? []),
    ...(snapshot?.jobs.filter((job) => job.stage !== "waiting" && !jobIsFuture(job, snapshot.day)) ?? []),
  ];
  const displayedStage = (job: DispatchJob) =>
    pendingDrop?.scope === snapshot?.scope && job.id === pendingDrop?.id &&
    job.version === pendingDrop.version && job.stage === pendingDrop.stage
      ? pendingDrop.destination
      : job.stage;
  const confirmedColumns = Object.fromEntries(stages.map((stage) => {
    const jobs = currentJobs.filter((job) => displayedStage(job) === stage);
    const order = activeOrder?.[stage];
    if (!order) return [stage, jobs];
    const rank = new Map(order.map((id, index) => [id, index]));
    return [stage, jobs.sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length))];
  }));
  const rawColumns = !disabled && dragged?.scope === snapshot?.scope && dragged?.day === snapshot?.day && previewColumns
    ? previewColumns
    : confirmedColumns;
  const waitingCurrentGroups = snapshot ? groupWaitingJobs(rawColumns.waiting ?? [], snapshot.day).current : [];
  const columns: Record<string, DispatchJob[]> = { ...rawColumns, waiting: waitingCurrentGroups.flatMap((group) => group.jobs) };
  const columnCount = (stage: Stage) =>
    columns[stage].length + (stage === "waiting" ? waitingGroups?.tomorrow.length ?? 0 : 0);
  const endDrag = () => {
    setDragged(null);
    setPreviewColumns(null);
  };
  const laterWaitingIds = new Set(waitingGroups?.later.map(jobId));
  const futureJobs = snapshot?.jobs.filter((job) => job.stage === "waiting"
    ? laterWaitingIds.has(job.id)
    : jobIsFuture(job, snapshot.day)) ?? [];
  const openCard = (button: HTMLElement, id: string) => {
    trigger.current = button;
    void openDetail(id);
  };
  return (
    <main className={records ? "dispatch-page dispatch-records-page" : "dispatch-page"} data-dispatch-theme={theme}>
      <div
        className="dispatch-content"
        data-active-stage={mobileStage}
        inert={!api.connected}
        aria-hidden={!api.connected || undefined}
      >
        <header className="dispatch-header">
          <div className="dispatch-heading">
            <h1>งานจัดส่ง</h1>
            {snapshot && <p>{dateLabel(snapshot.day)}</p>}
          </div>
          <div className="dispatch-header-actions">
            <nav className="dispatch-view-nav" aria-label="มุมมองงานจัดส่ง">
              <a href="/dispatch" aria-current={records ? undefined : "page"}>บอร์ด</a>
              <a href="/dispatch/records" aria-current={records ? "page" : undefined}>รายการจัดส่ง</a>
            </nav>
            <button
              type="button"
              className="dispatch-theme-toggle"
              aria-label={themeLabel}
              title={themeLabel}
              onClick={toggleTheme}
            >
              <BoardIcon icon={themeIcon} />
            </button>
          </div>
        </header>
        {notice && !selection && (
          <p role="alert" className="dispatch-notice">
            {notice}
          </p>
        )}
        {records && snapshot && (
          <Suspense fallback={<p role="status">กำลังโหลดรายการจัดส่ง…</p>}>
            <DispatchRecordsTable snapshot={snapshot} onOpen={openCard} onRequest={requestRecords} />
          </Suspense>
        )}
        {!records && snapshot && (
          <>
            <nav className="dispatch-stage-picker" aria-label="สถานะงานจัดส่ง">
              {stages.map((stage) => (
                <button key={stage} type="button" aria-pressed={mobileStage === stage} onClick={() => selectStage(stage)}>
                  {stageLabels[stage]}
                  <span className="dispatch-stage-count">{columnCount(stage)}</span>
                </button>
              ))}
            </nav>
            <Kanban
              key={snapshot.scope}
              value={columns}
              onValueChange={setPreviewColumns}
              restoreOnCancel
              canPreviewItem={() => !!dragged && !disabled}
              getItemValue={jobId}
              accessibility={{ screenReaderInstructions: { draggable: "กด Space เพื่อย้ายงาน ใช้ปุ่มลูกศรเลือกคอลัมน์ กด Space เพื่อวาง หรือ Escape เพื่อยกเลิก" } }}
              onDragStart={({ active }) => {
                const job = snapshot.jobs.find((item) => item.id === active.id);
                if (job) setDragged({ id: job.id, version: job.version, stage: job.stage, scope: snapshot.scope, day: snapshot.day });
              }}
              onDragCancel={endDrag}
              onDragEnd={endDrag}
              onValueCommit={async (placement, { event, overContainer }) => {
                if (disabled || !api.isReady() || !dragged || dragged.id !== event.active.id || snapshot.scope !== dragged.scope || snapshot.day !== dragged.day) return;
                const target = event.over?.id;
                if (!target || (target !== overContainer && !columns[overContainer]?.some((item) => item.id === target))) return;
                const destination = stages.find((stage) => stage === overContainer);
                if (!destination) return;
                const job = snapshot.jobs.find((value) => value.id === dragged.id);
                if (!job || job.version !== dragged.version || job.stage !== dragged.stage || jobIsFuture(job, snapshot.day)) {
                  setNotice("งานนี้มีการเปลี่ยนแปลงแล้ว กรุณาโหลดข้อมูลล่าสุด");
                  return;
                }
                setBoardOrder({
                  scope: snapshot.scope,
                  day: snapshot.day,
                  ids: Object.fromEntries(stages.map((stage) => [stage, (stage === "waiting"
                    ? groupWaitingJobs(placement[stage], snapshot.day).current.flatMap((group) => group.jobs)
                    : placement[stage]).map(jobId)])),
                });
                if (destination === dragged.stage) return;
                setPendingDrop({ ...dragged, destination });
                if (!await save(job, { version: dragged.version, stage: destination }, true)) {
                  setBoardOrder(boardOrder);
                }
                setPendingDrop(null);
              }}
            >
              <KanbanBoard ref={boardRef} onScroll={syncMobileStage} className="dispatch-board" aria-label="งานจัดส่งวันนี้">
                {stages.map((stage) => {
                  const jobs = columns[stage];
                  const renderCard = (job: DispatchJob) => (
                    <KanbanItem key={job.id} value={job.id} disabled={disabled} className="dispatch-sortable-card">
                      <KanbanItemHandle
                        render={<button type="button" disabled={disabled} />}
                        className="dispatch-card dispatch-card-handle"
                        aria-label={`ดูรายละเอียด ${job.productId}`}
                        aria-describedby={`dispatch-time-${job.id}`}
                        aria-keyshortcuts="Space"
                        onClick={(event) => openCard(event.currentTarget, job.id)}
                      >
                        <JobCardContent job={job} snapshot={snapshot} sortable />
                      </KanbanItemHandle>
                    </KanbanItem>
                  );
                  return (
                    <KanbanColumn
                      key={stage}
                      value={stage}
                      render={<section />}
                      className="dispatch-column"
                      data-dispatch-stage={stage}
                      aria-label={stageLabels[stage]}
                    >
                      <h2>
                        <BoardIcon icon={stageIcons[stage]} />
                        {stageLabels[stage]}
                        <span className="dispatch-count">{columnCount(stage)}</span>
                      </h2>
                      <KanbanColumnContent value={stage} className="dispatch-card-list">
                        {stage === "waiting" ? waitingCurrentGroups.filter((group) => group.jobs.length > 0).map((group) => {
                          const dateIcon = waitingDateIcons[group.id];
                          return (
                            <div key={group.id} className="dispatch-date-group" data-date-group={group.id}>
                              <div className="dispatch-date-header">
                                <h3 className="dispatch-date-heading">
                                  {dateIcon ? <BoardIcon icon={dateIcon} /> : <i aria-hidden="true" />}
                                  {group.label}
                                </h3>
                                <span className="dispatch-date-count">{group.jobs.length}</span>
                              </div>
                              {group.jobs.map(renderCard)}
                            </div>
                          );
                        }) : jobs.map(renderCard)}
                        {jobs.length === 0 && !(stage === "waiting" && waitingGroups?.tomorrow.length) && <div className="dispatch-empty"><BoardIcon icon={stageIcons[stage]} /><p>ยังไม่มีงาน</p></div>}
                      </KanbanColumnContent>
                      {stage === "waiting" && !!waitingGroups?.tomorrow.length && (
                        <section className="dispatch-planning" aria-label="พรุ่งนี้">
                          <span className="dispatch-planning-title"><BoardIcon icon={Calendar03Icon} />งานตามวันนัด</span>
                          <div className="dispatch-date-group" data-date-group="tomorrow">
                            <div className="dispatch-date-header">
                              <h3 className="dispatch-date-heading"><BoardIcon icon={Calendar03Icon} />พรุ่งนี้</h3>
                              <span className="dispatch-date-count">{waitingGroups.tomorrow.length}</span>
                            </div>
                            {waitingGroups.tomorrow.map((job) => (
                              <button key={job.id} type="button" className="dispatch-card" disabled={disabled} aria-label={`ดูรายละเอียด ${job.productId}`} aria-describedby={`dispatch-time-${job.id}`} onClick={(event) => openCard(event.currentTarget, job.id)}>
                                <JobCardContent job={job} snapshot={snapshot} />
                              </button>
                            ))}
                          </div>
                        </section>
                      )}
                    </KanbanColumn>
                  );
                })}
              </KanbanBoard>
              <KanbanOverlay
                aria-hidden
                className="dispatch-drag-overlay"
                {...(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? { dropAnimation: null } : {})}
              >
                <div className="dispatch-drag-outline" data-dispatch-theme={theme} />
              </KanbanOverlay>
            </Kanban>
            {futureJobs.length > 0 && (
              <section className="dispatch-column dispatch-scheduled" aria-label="งานตามวันนัด">
                <h2>
                  <BoardIcon icon={Calendar03Icon} />
                  งานตามวันนัด
                  <span className="dispatch-count">{futureJobs.length}</span>
                </h2>
                {futureJobs.map((job) => (
                  <button key={job.id} type="button" className="dispatch-card" disabled={disabled} aria-label={`ดูรายละเอียด ${job.productId}`} aria-describedby={`dispatch-time-${job.id}`} onClick={(event) => openCard(event.currentTarget, job.id)}>
                    <JobCardContent job={job} snapshot={snapshot} />
                  </button>
                ))}
              </section>
            )}
          </>
        )}
      </div>
      <Dialog.Root
        modal={api.connected}
        open={selection !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            ++request.current;
            setSelection(null);
            setNotice("");
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="dispatch-dialog-backdrop" />
          <Dialog.Popup
            className="dispatch-dialog"
            data-dispatch-theme={theme}
            finalFocus={trigger}
            inert={!api.connected}
            aria-hidden={!api.connected || undefined}
          >
            <header>
              <Dialog.Title>
                {selectedJob?.productId ?? "กำลังโหลดรายละเอียด"}
              </Dialog.Title>
              <Dialog.Description>รายละเอียดงานจัดส่ง</Dialog.Description>
            </header>
            {selection?.kind === "loading" && <p role="status">กำลังโหลด…</p>}
            {selectedJob && (
              <>
                <fieldset
                  disabled={disabled || stale}
                  className="dispatch-fields"
                >
                  {selection?.kind === "editing" ? (
                    <>
                      <label>
                        วิธีจัดส่ง
                        <DispatchSelect
                          value={selection.methodId}
                          onChange={(event) =>
                            setSelection({
                              ...selection,
                              methodId: event.target.value,
                            })
                          }
                        >
                          {snapshot?.methods.map((method) => (
                            <option key={method.id} value={method.id}>
                              {method.label}
                            </option>
                          ))}
                        </DispatchSelect>
                      </label>
                      <label>
                        สถานะ
                        <DispatchSelect
                          value={selection.stage}
                          onChange={(event) => {
                            const value = stages.find(
                              (stage) => stage === event.target.value,
                            );
                            if (value)
                              setSelection({ ...selection, stage: value });
                          }}
                        >
                          {stages.map((stage) => (
                            <option key={stage} value={stage}>
                              {stageLabels[stage]}
                            </option>
                          ))}
                        </DispatchSelect>
                      </label>
                      <label className="dispatch-field-full">
                        วันและเวลานัดส่ง · กรุงเทพฯ
                        <input
                          type="datetime-local"
                          value={selection.scheduledAt}
                          onChange={(event) =>
                            setSelection({
                              ...selection,
                              scheduledAt: event.target.value,
                            })
                          }
                        />
                        <span className="dispatch-field-hint">
                          เว้นว่างหากไม่มีวันนัด
                        </span>
                      </label>
                    </>
                  ) : (
                    <>
                      <div>
                        <span>วิธีจัดส่ง</span>
                        <p>
                          {snapshot?.methods.find(
                            (method) => method.id === selectedJob.methodId,
                          )?.label ?? selectedJob.methodId}
                        </p>
                      </div>
                      <div>
                        <span>สถานะ</span>
                        <p>{stageLabels[selectedJob.stage]}</p>
                      </div>
                    </>
                  )}
                  <div>
                    <span>ผู้บันทึก</span>
                    <p>{selectedJob.submitter}</p>
                  </div>
                  <div>
                    <span>เวลาที่บันทึก</span>
                    <p>{clockTime(selectedJob.recordedAt)} น.</p>
                  </div>
                  {selection?.kind === "detail" && selectedJob.scheduledAt && (
                    <div className="dispatch-field-full">
                      <span>วันและเวลานัดส่ง · กรุงเทพฯ</span>
                      <p>
                        {toBangkok(selectedJob.scheduledAt).replace("T", " ")}
                      </p>
                    </div>
                  )}
                </fieldset>
                <section className="dispatch-original">
                  <h3>ข้อความต้นฉบับจาก LINE</h3>
                  <pre>{selectedJob.originalText ?? "ไม่มีข้อความต้นฉบับ"}</pre>
                </section>
              </>
            )}
            {stale && (
              <div className="dispatch-stale" role="alert">
                <p>งานนี้มีการเปลี่ยนแปลงแล้ว โหลดข้อมูลล่าสุดก่อนแก้ไข</p>
                <button
                  className="dispatch-button"
                  disabled={disabled}
                  onClick={() => selectedJob && void openDetail(selectedJob.id)}
                >
                  โหลดข้อมูลล่าสุด
                </button>
              </div>
            )}
            {notice && (
              <p role="alert" className="dispatch-notice">
                {notice}
              </p>
            )}
            <footer>
              <Dialog.Close disabled={busy} className="dispatch-button">
                ปิด
              </Dialog.Close>
              {selection?.kind === "detail" && (
                <button
                  className="dispatch-button dispatch-primary"
                  disabled={disabled || stale}
                  onClick={() =>
                    setSelection({
                      kind: "editing",
                      job: selection.job,
                      scope: selection.scope,
                      stage: selection.job.stage,
                      methodId: selection.job.methodId,
                      scheduledAt: toBangkok(selection.job.scheduledAt),
                    })
                  }
                >
                  แก้ไข
                </button>
              )}
              {selection?.kind === "editing" && (
                <button
                  className="dispatch-button dispatch-primary"
                  disabled={
                    disabled ||
                    stale ||
                    (selection.stage === selection.job.stage &&
                      (selection.job.stage === "sent" ||
                        (selection.methodId === selection.job.methodId &&
                          selection.scheduledAt === toBangkok(selection.job.scheduledAt))))
                  }
                  onClick={() => {
                    try {
                      const scheduledAt = fromBangkok(selection.scheduledAt);
                      void save(selection.job, {
                        version: selection.job.version,
                        ...(selection.stage !== selection.job.stage
                          ? { stage: selection.stage }
                          : {}),
                        ...(selection.methodId !== selection.job.methodId
                          ? { methodId: selection.methodId }
                          : {}),
                        ...(selection.scheduledAt !==
                        toBangkok(selection.job.scheduledAt)
                          ? { scheduledAt }
                          : {}),
                      });
                    } catch {
                      setNotice("กรุณาระบุวันและเวลาที่ถูกต้อง");
                    }
                  }}
                >
                  {busy ? "กำลังบันทึก…" : "บันทึก"}
                </button>
              )}
            </footer>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
      {!api.connected && (
        <div
          className={`dispatch-reconnecting ${snapshot ? "dispatch-has-board" : ""}`}
          role="status"
          aria-live="polite"
        >
          <section>
            <div className="dispatch-wifi">
              <WifiOff01 />
            </div>
            <div>
              <h2>กำลังเชื่อมต่อใหม่</h2>
              <p>
                {api.error || "การเชื่อมต่อขาดหาย ระบบจะแสดงงานเมื่อได้รับข้อมูลล่าสุด"}
              </p>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
