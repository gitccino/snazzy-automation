import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { ArrowLeft01Icon, GridViewIcon } from "@hugeicons/core-free-icons";
import { Ban, Check, ExclamationMark, LoaderCircle, Minus, X } from "lucide-react";
import type { ManualBatchView, ManualGroup, ManualStart } from "../../../src/import/manual-types";
import { Button } from "./components/arc/button/button";
import { Input } from "./components/arc/input/input";
import { Icon } from "./components/arc/lib/icons";
import { PhotoMenu, PhotoMenuChoices } from "./photo-menu";
import { ThemeSwitch, type Theme } from "./components/arc/theme-switch/theme-switch";
import { ReviewStrip } from "./review-strip";
import { PhotoActionIcon, PhotoGrid } from "./photo-gesture";
import cloudUpload from "./icons/CloudUpload.png";
import "./manual-upload.css";

const uploadThemeKey = "snazzy-upload-theme";
const uploadColumnsKey = "snazzy-upload-columns";
const columnOptions = ["Auto", 2, 3, 4, 5, 6, 7, 8] as const;
type Columns = typeof columnOptions[number];

function usePhotoColumns() {
  const [preference, setPreference] = useState<Columns>(() => {
    try {
      const saved = localStorage.getItem(uploadColumnsKey);
      return columnOptions.find(value => String(value) === saved) ?? "Auto";
    } catch {
      return "Auto";
    }
  });
  const [media] = useState(() => window.matchMedia?.("(min-width: 40rem)"));
  const [wide, setWide] = useState(media?.matches ?? false);
  useEffect(() => {
    if (!media) return;
    const update = () => setWide(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [media]);

  const options = wide ? columnOptions : columnOptions.slice(0, 5);
  const columns = options.includes(preference) ? preference : "Auto";
  function choose(value: Columns) {
    setPreference(value);
    try {
      localStorage.setItem(uploadColumnsKey, String(value));
    } catch {
      // The layout can still change for this session.
    }
  }
  return { columns, options, choose, wide };
}

function ColumnIcon({ columns }: { columns: Columns }) {
  if (columns === "Auto") {
    return (
      <svg aria-hidden="true" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="M11 4H6Q4 4 4 6V11M21 4H26Q28 4 28 6V11M4 21V26Q4 28 6 28H11M21 28H26Q28 28 28 26V21" />
        <rect x="11" y="11" width="10" height="10" rx="3" />
      </svg>
    );
  }

  const gap = columns > 5 ? 1.25 : 1.6;
  const cell = (32 - (columns - 1) * gap) / columns;
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" fill="currentColor">
      {Array.from({ length: columns * columns }, (_, i) => (
        <rect key={i} x={(i % columns) * (cell + gap)} y={Math.floor(i / columns) * (cell + gap)}
          width={cell} height={cell} rx={cell * 0.24} />
      ))}
    </svg>
  );
}

function GridOptions({ columns, options, choose }: ReturnType<typeof usePhotoColumns>) {
  return <Popover.Root modal>
    <Popover.Trigger render={<Button type="button" size="sm" variant="secondary" className="manual-grid-trigger" />}
      aria-label="Grid options" title="Grid options">
      <Icon icon={GridViewIcon} />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner align="end" sideOffset={6} collisionPadding={8} className="z-50">
        <Popover.Popup className="manual-grid-options" aria-label="Columns">
          <div className="manual-grid-choices">
            {options.map(value => (
              <Popover.Close key={value} onClick={() => choose(value)}
                aria-label={value === "Auto" ? "Auto" : `${value} columns`}
                aria-pressed={columns === value}
                render={<Button type="button" variant={columns === value ? "primary" : "ghost"} />}>
                <span className="manual-grid-choice">
                  <ColumnIcon columns={value} />
                  {value}
                </span>
              </Popover.Close>
            ))}
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

function focusRecapture(input: HTMLInputElement | null) {
  if (!input) return;
  // iOS Safari can pan even a fixed dialog to center the caret. Keep the field
  // outside its scroll-to-focus calculation until the next paint.
  if (window.CSS?.supports("-webkit-touch-callout", "none")) {
    input.style.transform = "translateY(-200vh)";
    requestAnimationFrame(() => { input.style.transform = ""; });
  }
  input.focus({ preventScroll: true });
}

function UploadThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      return localStorage.getItem(uploadThemeKey) === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  });

  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.dataset.theme;
    if (theme === "dark") root.dataset.theme = "dark";
    else delete root.dataset.theme;
    return () => {
      if (previous) root.dataset.theme = previous;
      else delete root.dataset.theme;
    };
  }, [theme]);

  return <ThemeSwitch iconOnly theme={theme} onThemeChange={next => {
    setTheme(next);
    try {
      localStorage.setItem(uploadThemeKey, next);
    } catch {
      // Keep the switch usable when browser storage is blocked.
    }
  }} />;
}

const actions = { new: "New", recapture: "Recapture", ignore: "Ignore" };

function UploadBadge({ action, code, invalid }: {
  action?: ManualStart["action"];
  code?: string;
  invalid?: boolean;
}) {
  const tone = action === "new" ? "green" : action === "recapture" ? "blue" : "neutral";
  return (
    <span className="v2-badge manual-photo-badge" data-tone={invalid ? "red" : tone}>
      {action && <PhotoActionIcon action={action} />}
      <span className="truncate">{code || (action ? actions[action] : "Unassigned")}</span>
    </span>
  );
}

const errors: Record<string, string> = {
  first_photo: "Start a group on photo 1.",
  four_photos: "New products need at least four photos.",
  code_missing: "Enter the existing product code.",
  code_invalid: "Use a code like A-123.",
  code_unknown: "This product code was not found.",
  code_ambiguous: "More than one product matches this code.",
  code_changed: "The Airtable match changed. Review the group again.",
  lookup_unavailable: "Airtable is unavailable. Try Review again.",
  recapture_unavailable: "Recapture is unavailable for this batch.",
  review_targets_changed: "A product match could not be confirmed. Check the groups in Review.",
  review_required: "Review all groups before finishing.",
  expired: "This upload link has expired.",
  forbidden: "Your account does not have upload access.",
  unauthorized: "Sign in to open this upload.",
  not_found: "This upload is unavailable.",
  batch_changed: "This batch changed. Reload to see the latest version.",
  unavailable: "The upload service is unavailable. Try again.",
  apply_pending: "Retry to continue from the saved groups.",
  manual_recapture_busy: "Another upload is saving photos to this product. Retry to check whether it has finished.",
  manual_recapture_unresolved: "The last save could not be verified. Retry to check it, or ask the batch owner to review it.",
  manual_photo_changed: "Photos in a saved batch are missing or out of order. Ask the batch owner to check the album.",
  manual_qr_history: "Earlier QR history needs checking before this batch can be prepared.",
  manual_mixed_qr: "This batch contains a QR marker. Remove it before scanning again.",
};

const uploadResults = {
  preparing: { title: "Preparing photos", icon: LoaderCircle },
  applying: { title: "Saving groups to Airtable", icon: LoaderCircle },
  empty: { title: "No new photos", icon: Minus },
  cancelled: { title: "Batch cancelled", icon: Ban },
  done: { title: "Upload complete", icon: Check },
  retry: { title: "Upload paused", icon: ExclamationMark },
  failed: { title: "Photo preparation failed", icon: X },
};

function message(code: string) {
  return errors[code] ?? "The upload could not continue. Try again or ask the batch owner to check it.";
}

function tileErrorHint(code: string) {
  if (code === "first_photo") return "Start on photo 1";
  if (code === "four_photos") return "Need 4 photos";
  if (code === "code_missing") return "Code needed";
  if (code === "code_invalid") return "Invalid code";
  if (code === "code_unknown") return "Code not found";
  if (code === "code_ambiguous") return "Multiple matches";
  return "Check group";
}

function sameStart(group: ManualGroup, start: ManualStart) {
  if (group.start.position !== start.position || group.start.action !== start.action) return false;
  if (start.action !== "recapture") return true;
  return group.start.action === "recapture" && group.start.code === start.code;
}

function groupSize(starts: ManualStart[], position: number, count: number) {
  const index = starts.findIndex(item => item.position === position);
  if (index < 0) return 0;
  return (starts[index + 1]?.position ?? count) - position;
}

function activeError(group: ManualGroup | undefined, start: ManualStart, starts: ManualStart[], count: number) {
  const code = group?.error;
  if (!code || !group || !sameStart(group, start)) return undefined;
  if (code === "first_photo") return undefined;
  if (code === "four_photos") return groupSize(starts, start.position, count) < 4 ? code : undefined;
  if (code === "code_missing") return start.action === "recapture" && !start.code ? code : undefined;
  return code;
}

export function ManualUpload({ id }: { id: string }) {
  const endpoint = `/api/upload/${id}`;
  const grid = usePhotoColumns();
  const [batch, setBatch] = useState<ManualBatchView>();
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [selection, setSelection] = useState<{ position: number; anchor: HTMLButtonElement }>();
  const selected = selection?.position;
  const [code, setCode] = useState("");
  const [enteringCode, setEnteringCode] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [highlight, setHighlight] = useState<ManualGroup[]>([]);
  const [reviewed, setReviewed] = useState<ManualGroup[]>([]);
  const [pendingFocus, setPendingFocus] = useState<number>();
  const recaptureButton = useRef<HTMLButtonElement>(null);
  const page = useRef<HTMLElement>(null);
  const heading = useRef<HTMLElement>(null);
  const alertBanner = useRef<HTMLParagraphElement>(null);
  const photoButtons = useRef(new Map<number, HTMLButtonElement>());
  const currentState = batch?.state;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { signal: controller.signal });
        const data = await response.json() as ManualBatchView & { error?: string };
        if (!response.ok) throw new Error(data.error ?? "unavailable");
        if (controller.signal.aborted) return;
        setBatch(data);
        if (data.groups) setReviewed(data.groups);
        if (data.groups && !currentState) setReview(true);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "unavailable");
      }
    }
    if (!currentState || currentState === "preparing" || currentState === "applying") void load();
    const timer = currentState === "applying" || currentState === "preparing" ? window.setInterval(load, 2500) : undefined;
    return () => { controller.abort(); clearInterval(timer); };
  }, [endpoint, currentState]);

  async function change(command: "save" | "review" | "done" | "cancel", starts?: ManualStart[]) {
    if (!batch || busy) return false;
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: command, revision: batch.revision, ...(starts ? { starts } : {}), ...(command === "cancel" ? { confirmed: true } : {}) }),
      });
      const data = await response.json() as ManualBatchView & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "unavailable");
      setBatch(data);
      if (data.groups) setReviewed(data.groups);
      if (command === "review" || command === "done") {
        setConfirmCancel(false);
        setHighlight([]);
        setReview(true);
      }
      if (command === "cancel") setConfirmCancel(false);
      if (command === "save") setSelection(undefined);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "unavailable");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function choosePhoto(position: number, recapture = false) {
    const anchor = photoButtons.current.get(position);
    if (!anchor) return;
    const start = batch?.starts.find(item => item.position === position);
    setCode(start?.action === "recapture" ? start.code : "");
    setEnteringCode(recapture);
    setError(undefined);
    setSelection({ position, anchor });
  }

  function saveBoundary(next?: ManualStart) {
    if (!batch) return;
    const starts = batch.starts.filter(item => item.position !== (next?.position ?? selected));
    if (next) starts.push(next);
    void change("save", starts.sort((a, b) => a.position - b.position));
  }

  const editable = batch?.state === "editing" || batch?.state === "reviewed";
  const showingReview = Boolean(batch?.groups && (review || !editable));
  const grouping = Boolean(batch && editable && !showingReview);
  const result = currentState === "editing" || currentState === "reviewed" ? undefined : currentState;
  const ResultIcon = result && uploadResults[result].icon;
  const centeredHeading = showingReview || Boolean(result);
  const recovery = result === "retry" || result === "failed";
  const canFinish = batch?.state === "reviewed" && Boolean(batch.groups?.length);
  const photoCount = batch && `${batch.count} ${batch.count === 1 ? "photo" : "photos"}`;
  const topError = selected === undefined ? error : undefined;
  const batchError = recovery ? undefined : batch?.error;

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const root = page.current;
    if (!editable || !viewport || !root) return;

    // Embedded browsers can resize only the visible area when their toolbars move.
    const updateViewport = () => {
      const bottom = viewport.offsetTop + viewport.height;
      root.style.setProperty("--visible-bottom", `${bottom}px`);
    };
    updateViewport();
    viewport.addEventListener("resize", updateViewport);
    viewport.addEventListener("scroll", updateViewport);
    window.addEventListener("resize", updateViewport);
    return () => {
      viewport.removeEventListener("resize", updateViewport);
      viewport.removeEventListener("scroll", updateViewport);
      window.removeEventListener("resize", updateViewport);
      root.style.removeProperty("--visible-bottom");
    };
  }, [editable]);

  useEffect(() => {
    if (!showingReview && !result) return;
    heading.current?.scrollIntoView?.({ block: "start" });
  }, [showingReview, result]);

  useEffect(() => {
    if (showingReview || pendingFocus === undefined) return;
    const target = photoButtons.current.get(pendingFocus);
    setPendingFocus(undefined);
    if (!target) return;
    target.scrollIntoView?.({ block: "center" });
    target.focus({ preventScroll: true });
  }, [showingReview, pendingFocus]);

  useEffect(() => {
    if (topError || batchError) alertBanner.current?.scrollIntoView?.({ block: "start" });
  }, [topError, batchError]);

  function edit() {
    const groups = batch?.groups ?? [];
    const problems = groups.filter(group => group.error);
    const first = problems[0];
    setReviewed(groups);
    setHighlight(problems);
    setConfirmCancel(false);
    setPendingFocus(first ? (first.error === "first_photo" ? 0 : first.start.position) : 0);
    setReview(false);
  }

  const selectedStart = selected !== undefined ? batch?.starts.find(item => item.position === selected) : undefined;
  const selectedReviewed = selectedStart ? reviewed.find(group => sameStart(group, selectedStart)) : undefined;
  const normalizedCode = code.trim().toUpperCase();
  const codeFormatInvalid = Boolean(normalizedCode && !/^A-[1-9]\d*$/.test(normalizedCode));
  const selectedMatch = selectedReviewed?.match && selectedReviewed.start.action === "recapture" && selectedReviewed.start.code === normalizedCode
    ? selectedReviewed.match
    : undefined;
  const headingText = result ? uploadResults[result].title : showingReview ? "Review upload" : "Group photos";

  return (
    <main ref={page} className="manual-upload">
      <header ref={heading} className={centeredHeading ? "manual-heading manual-heading-centered" : "manual-heading"} data-result={result}>
        <div role={recovery ? "alert" : result ? "status" : undefined}>
          {centeredHeading && (
            <div className="manual-heading-logo" aria-hidden="true">
              <img src={cloudUpload} alt="" />
              {ResultIcon && <ResultIcon size={26} strokeWidth={3} />}
            </div>
          )}
          <h1 className="v2-title flex items-center gap-2 max-[370px]:gap-1">
            {!centeredHeading && (
              <img className="-mx-1 size-10 shrink-0 max-[370px]:size-8" src={cloudUpload} alt="" />
            )}
            {headingText}
          </h1>
          {result === "cancelled" && <p className="manual-result-detail">Send /upload in LINE to scan again.</p>}
          {recovery && (
            <p className="manual-result-detail">
              {batch?.error && errors[batch.error] || (result === "retry"
                ? errors.apply_pending : "Cancel this batch, then send /upload in LINE to scan again.")}
            </p>
          )}
          {showingReview && batch?.groups && (
            <p className="manual-review-summary">
              {batch.groups.length} {batch.groups.length === 1 ? "group" : "groups"} · {photoCount}
            </p>
          )}
        </div>
        <div className="ml-auto flex items-center gap-2 max-[370px]:gap-1">
          {!centeredHeading && batch?.count ? <p className="mr-1 max-[370px]:mr-0 max-[370px]:text-xs">{photoCount}</p> : null}
          {grouping && <GridOptions {...grid} />}
          <UploadThemeSwitch />
        </div>
      </header>
      {topError && <p ref={alertBanner} role="alert" className="manual-banner manual-error">{message(topError)}</p>}
      {!batch && !error && <p role="status">Opening the batch…</p>}
      {batchError && <p ref={topError ? undefined : alertBanner} role="alert" className="manual-banner manual-error">{message(batchError)}</p>}
      {(result === "retry" || result === "applying") && (
        <div className="manual-actions justify-center">
          <Button variant="primary" disabled={busy} onClick={() => change("done")}>
            {result === "retry" ? "Retry" : "Check progress"}
          </Button>
        </div>
      )}
      {grouping && batch && (
        <>
          <p className="manual-hint">Tap the first photo of each product, or hold and slide to choose.</p>
          <PhotoGrid columns={grid.columns === "Auto" ? undefined : grid.columns} onChoose={(position, action) => {
            if (action === "recapture") {
              choosePhoto(position, true);
            } else {
              saveBoundary({ position, action });
            }
          }}>
            {Array.from({ length: batch.count }, (_, position) => {
              const start = batch.starts.find(item => item.position === position);
              const reviewedGroup = start ? reviewed.find(group => sameStart(group, start)) : undefined;
              const startError = start ? activeError(reviewedGroup, start, batch.starts, batch.count) : undefined;
              const missingFirst = position === 0 && !start && highlight.some(group => group.error === "first_photo");
              const dimmed = highlight.length > 0 && !highlight.some(group => {
                const end = group.start.position + group.count;
                return position >= (group.error === "first_photo" ? 0 : group.start.position) && position < end;
              });
              const showLabel = start || (position === 0 && (batch.starts.length > 0 || missingFirst));
              const match = reviewedGroup?.match;
              const codeLabel = start?.action === "recapture"
                ? match ? [match.code, match.name].filter(Boolean).join(" · ") : start.code
                : undefined;
              const issue = missingFirst ? "first_photo" : startError ??
                (start?.action === "recapture" && !start.code ? "code_missing" : undefined);
              const label = start ? actions[start.action] : "Unassigned";
              const hint = issue && tileErrorHint(issue);
              const description = [label, codeLabel, hint].filter(Boolean).join(" · ");
              return (
                <Fragment key={position}>
                  {hint && <li className="manual-group-warning manual-error" aria-hidden="true">{hint}</li>}
                  <li data-start={Boolean(start)} className={dimmed ? "manual-dimmed" : undefined}>
                    <button
                      ref={node => {
                        if (node) photoButtons.current.set(position, node);
                        else photoButtons.current.delete(position);
                      }}
                      className="manual-photo"
                      data-position={position}
                      disabled={busy}
                      type="button"
                      aria-label={`Photo ${position + 1}${start ? `, ${actions[start.action]} group start` : ""}`}
                      aria-describedby={showLabel ? `group-${position}` : undefined}
                      title={showLabel ? description : undefined}
                      data-error={issue ? "true" : undefined}
                      onClick={() => choosePhoto(position)}
                    >
                      <span className="manual-photo-frame" aria-hidden="true">
                        <img src={`${endpoint}/photo/${position}`} draggable={false} alt="" loading="lazy" />
                        {showLabel && (
                          <UploadBadge action={start?.action} code={start?.action === "recapture" ? start.code : undefined} invalid={Boolean(issue)} />
                        )}
                      </span>
                    </button>
                    {showLabel && <span id={`group-${position}`} className="sr-only">{description}</span>}
                  </li>
                </Fragment>
              );
            })}
          </PhotoGrid>
        </>
      )}
      {batch?.groups && showingReview && (
        <ol className="manual-review-list">
          {batch.groups.map(group => (
            <ReviewStrip key={group.start.position} group={group} endpoint={endpoint} wide={grid.wide}
              badge={<UploadBadge action={group.start.action} />} errorMessage={group.error && message(group.error)} />
          ))}
        </ol>
      )}
      {batch && (editable || batch.state === "failed") && (
        <footer
          key={grouping ? "group-actions" : "review-actions"}
          className={editable ? "manual-actions manual-actions-fixed" : "manual-actions"}
        >
          {grouping && !confirmCancel && <Button variant="primary" disabled={busy} onClick={() => change("review")}>Review</Button>}
          {editable && showingReview && <>
            <Button variant="primary" disabled={busy || !canFinish} onClick={() => change("done")}>Done</Button>
            <Button variant="ghost" disabled={busy} onClick={edit}>Edit</Button>
          </>}
          {(batch.state === "failed" || grouping) && !confirmCancel &&
            <Button variant="ghost" className="manual-danger" disabled={busy} onClick={() => setConfirmCancel(true)}>Cancel batch</Button>}
          {confirmCancel && <>
            <p className="manual-cancel-prompt">Release these photos for a new scan?</p>
            <Button variant="ghost" className="manual-danger" disabled={busy} onClick={() => change("cancel")}>Release photos</Button>
            <Button disabled={busy} onClick={() => setConfirmCancel(false)}>Keep batch</Button>
          </>}
        </footer>
      )}
      <PhotoMenu selection={selection} busy={busy} src={`${endpoint}/photo/${selected}`} onDismiss={() => setSelection(undefined)}>
        {selected !== undefined && (enteringCode ? (
          <form className="manual-menu-form" onSubmit={event => {
            event.preventDefault();
            saveBoundary({ position: selected, action: "recapture", code: normalizedCode });
          }}>
            <Input ref={focusRecapture} label="Existing product code" maxLength={64} value={code} disabled={busy}
              onChange={event => setCode(event.target.value)} placeholder="A-123"
              error={codeFormatInvalid ? errors.code_invalid : undefined} />
            {selectedMatch && <p>Airtable match · {[selectedMatch.code, selectedMatch.name].filter(Boolean).join(" · ")}</p>}
            <div className="manual-recapture-actions">
              <Button type="button" variant="secondary" iconOnly aria-label="Back" disabled={busy} onClick={() => {
                setEnteringCode(false);
                setError(undefined);
                requestAnimationFrame(() => recaptureButton.current?.focus({ preventScroll: true }));
              }}>
                <Icon icon={ArrowLeft01Icon} size={20} />
              </Button>
              <Button type="submit" disabled={busy}>Save</Button>
            </div>
          </form>
        ) : (
          <PhotoMenuChoices selected={selectedStart?.action} busy={busy} recaptureRef={recaptureButton}
            onChoose={action => {
              if (action === "recapture") setEnteringCode(true);
              else if (action === "remove") saveBoundary();
              else saveBoundary({ position: selected, action });
            }} />
        ))}
        {error && <p className="manual-error" role="alert">{message(error)}</p>}
      </PhotoMenu>
    </main>
  );
}
