import { useEffect, useRef, useState } from "react";
import type { ManualBatchView, ManualGroup, ManualStart } from "../../../src/import/manual-types";
import "./manual-upload.css";

const actions = { new: "New", recapture: "Recapture", ignore: "No" };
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
  apply_pending: "The upload paused. Retry to continue from the saved groups.",
  manual_recapture_busy: "Another upload is saving photos to this product. Retry to check whether it has finished.",
  manual_recapture_unresolved: "The last save could not be verified. Retry to check it, or ask the batch owner to review it.",
  manual_photo_changed: "Photos in a saved batch are missing or out of order. Ask the batch owner to check the album.",
  manual_qr_history: "Earlier QR history needs checking before this batch can be prepared.",
  manual_mixed_qr: "This batch contains a QR marker. Remove it before scanning again.",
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
  const [batch, setBatch] = useState<ManualBatchView>();
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<number>();
  const [code, setCode] = useState("");
  const [action, setAction] = useState<ManualStart["action"]>();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [highlight, setHighlight] = useState<ManualGroup[]>([]);
  const [reviewed, setReviewed] = useState<ManualGroup[]>([]);
  const [pendingFocus, setPendingFocus] = useState<number>();
  const dialog = useRef<HTMLDialogElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLElement>(null);
  const alertBanner = useRef<HTMLParagraphElement>(null);
  const statusBanner = useRef<HTMLParagraphElement>(null);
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

  useEffect(() => {
    if (selected !== undefined) dialog.current?.showModal();
    else dialog.current?.close();
  }, [selected]);

  useEffect(() => {
    if (selected !== undefined && action === "recapture") codeInput.current?.focus();
  }, [selected, action]);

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
      if (command === "save") setSelected(undefined);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "unavailable");
      return false;
    } finally {
      setBusy(false);
    }
  }

  function choosePhoto(position: number) {
    const start = batch?.starts.find(item => item.position === position);
    setCode(start?.action === "recapture" ? start.code : "");
    setAction(start?.action);
    setError(undefined);
    setSelected(position);
  }

  function saveBoundary(next?: ManualStart) {
    if (!batch) return;
    const starts = batch.starts.filter(item => item.position !== selected);
    if (next) starts.push(next);
    void change("save", starts.sort((a, b) => a.position - b.position));
  }

  const editable = batch?.state === "editing" || batch?.state === "reviewed";
  const showingReview = Boolean(batch?.groups && (review || !editable));
  const grouping = Boolean(batch && editable && !showingReview);
  const canFinish = batch?.state === "reviewed" && Boolean(batch.groups?.length);
  const status: Partial<Record<ManualBatchView["state"], string>> = {
    preparing: "Preparing photos…",
    empty: "There are no new photos.",
    failed: "Photo preparation stopped.",
    applying: "Saving groups to Airtable…",
    done: "Upload complete.",
    cancelled: "Batch cancelled. Send /upload in LINE to scan again.",
  };
  const topError = selected === undefined ? error : undefined;
  const statusText = batch ? status[batch.state] : undefined;
  const bannerKey = [topError ?? "", batch?.error ?? "", statusText ? `${batch?.state}:${statusText}` : ""].filter(Boolean).join("|");

  useEffect(() => {
    if (!showingReview) return;
    heading.current?.scrollIntoView?.({ block: "start" });
  }, [showingReview]);

  useEffect(() => {
    if (showingReview || pendingFocus === undefined) return;
    const target = photoButtons.current.get(pendingFocus);
    setPendingFocus(undefined);
    if (!target) return;
    target.scrollIntoView?.({ block: "center" });
    target.focus({ preventScroll: true });
  }, [showingReview, pendingFocus]);

  useEffect(() => {
    if (!bannerKey) return;
    const target = alertBanner.current ?? statusBanner.current;
    target?.scrollIntoView?.({ block: "start" });
  }, [bannerKey]);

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
  const headingText = batch?.state === "done" ? "Upload complete" : showingReview ? "Review upload" : "Group photos";

  return (
    <main className="manual-upload">
      <header ref={heading} className="manual-heading">
        <h1>{headingText}</h1>
        {batch?.count ? <p>{batch.count} photos</p> : null}
      </header>
      {topError && <p ref={alertBanner} role="alert" className="manual-banner manual-error">{message(topError)}</p>}
      {!batch && !error && <p role="status">Opening the batch…</p>}
      {batch?.error && <p ref={topError ? undefined : alertBanner} role="alert" className="manual-banner manual-error">{message(batch.error)}</p>}
      {statusText && <p ref={statusBanner} role="status" className={batch?.state === "done" ? "manual-banner manual-status-done" : "manual-banner manual-status"}>{statusText}</p>}
      {grouping && batch && (
        <>
          <p className="manual-hint">Tap the first photo of a product to choose an action.</p>
          <ol className="manual-photos">
            {Array.from({ length: batch.count }, (_, position) => {
              const start = batch.starts.find(item => item.position === position);
              const reviewedGroup = start ? reviewed.find(group => sameStart(group, start)) : undefined;
              const startError = start ? activeError(reviewedGroup, start, batch.starts, batch.count) : undefined;
              const missingFirst = position === 0 && !start && highlight.some(group => group.error === "first_photo");
              const hasError = Boolean(startError) || missingFirst;
              const dimmed = highlight.length > 0 && !highlight.some(group => {
                const end = group.start.position + group.count;
                return position >= (group.error === "first_photo" ? 0 : group.start.position) && position < end;
              });
              const meta = start?.action === "recapture"
                ? reviewedGroup?.match
                  ? [reviewedGroup.match.code, reviewedGroup.match.name].filter(Boolean).join(" · ")
                  : start.code || "Code needed"
                : startError
                  ? tileErrorHint(startError)
                  : missingFirst
                    ? tileErrorHint("first_photo")
                    : undefined;
              const metaIsError = hasError || (start?.action === "recapture" && !start.code);
              return <li key={position} className={dimmed ? "manual-dimmed" : undefined}>
                <button
                  ref={node => {
                    if (node) photoButtons.current.set(position, node);
                    else photoButtons.current.delete(position);
                  }}
                  className="manual-photo"
                  type="button"
                  aria-label={`Photo ${position + 1}${start ? `, ${actions[start.action]} group start` : ""}`}
                  data-start={Boolean(start)}
                  data-action={start?.action}
                  data-error={hasError ? "true" : undefined}
                  onClick={() => choosePhoto(position)}
                >
                  <img src={`${endpoint}/photo/${position}`} alt="" loading="lazy" />
                  <span>{position + 1}{start && ` · ${actions[start.action]}`}</span>
                  {meta && <small className={metaIsError ? "manual-photo-meta manual-photo-meta-error" : "manual-photo-meta"}>{meta}</small>}
                </button>
              </li>;
            })}
          </ol>
        </>
      )}
      {batch?.groups && showingReview && (
        <ol className="manual-review-list">
          {batch.groups.map(group => {
            const showRawCode = group.start.action === "recapture" && Boolean(group.start.code) && group.match?.code !== group.start.code;
            return (
              <li key={group.start.position} className={group.error ? "manual-review-error" : undefined}>
                <img src={`${endpoint}/photo/${group.start.position}`} alt="" loading="lazy" />
                <div>
                  <strong>{actions[group.start.action]}</strong>
                  <p>Photos {group.start.position + 1}–{group.start.position + group.count}</p>
                  {showRawCode && group.start.action === "recapture" && <p>{group.start.code}</p>}
                  {group.match && <p>Airtable match · {[group.match.code, group.match.name].filter(Boolean).join(" · ")}</p>}
                  <p className={group.error ? "manual-error" : undefined}>{group.error ? message(group.error) : group.start.action === "ignore" ? "Ignored" : batch.state === "done" ? "Saved" : "Ready"}</p>
                </div>
                {group.match?.image && <img src={group.match.image} alt="Matched Airtable product" loading="lazy" referrerPolicy="no-referrer" />}
              </li>
            );
          })}
        </ol>
      )}
      {batch && (editable || ["failed", "retry", "applying"].includes(batch.state)) && (
        <footer
          key={grouping ? "group-actions" : "review-actions"}
          className={grouping ? "manual-actions manual-actions-sticky" : "manual-actions"}
        >
          {editable && showingReview && <button type="button" onClick={edit}>Edit</button>}
          {grouping && <button type="button" className="manual-primary" disabled={busy} onClick={() => change("review")}>Review</button>}
          {editable && showingReview && <button type="button" className="manual-primary" disabled={busy || !canFinish} onClick={() => change("done")}>Done</button>}
          {["retry", "applying"].includes(batch.state) &&
            <button type="button" className="manual-primary" disabled={busy} onClick={() => change("done")}>{batch.state === "retry" ? "Retry" : "Check progress"}</button>}
          {(batch.state === "failed" || grouping) && !confirmCancel &&
            <button type="button" onClick={() => setConfirmCancel(true)}>Cancel batch</button>}
          {confirmCancel && <>
            <p className="manual-cancel-prompt">Release these photos for a new scan?</p>
            <button type="button" disabled={busy} onClick={() => change("cancel")}>Release photos</button>
            <button type="button" onClick={() => setConfirmCancel(false)}>Keep batch</button>
          </>}
        </footer>
      )}
      <dialog ref={dialog} className="manual-dialog" onCancel={() => setSelected(undefined)}
        aria-labelledby="manual-photo-title">
        {selected !== undefined && (
          <>
            <h2 id="manual-photo-title">Photo {selected + 1}</h2>
            <div className="manual-choice manual-choice-actions">
              <button type="button" disabled={busy} aria-pressed={action === "new"} onClick={() => saveBoundary({ position: selected, action: "new" })}>New</button>
              <button type="button" disabled={busy} aria-pressed={action === "recapture"} onClick={() => setAction("recapture")}>Recapture</button>
              <button type="button" disabled={busy} aria-pressed={action === "ignore"} onClick={() => saveBoundary({ position: selected, action: "ignore" })}>No</button>
            </div>
            {action === "recapture" && (
              <form onSubmit={event => {
                event.preventDefault();
                saveBoundary({ position: selected, action: "recapture", code: normalizedCode });
              }}>
                <label>Existing product code <input ref={codeInput} maxLength={64} value={code} onChange={event => setCode(event.target.value)} placeholder="A-123" /></label>
                {codeFormatInvalid && <p className="manual-error">{errors.code_invalid}</p>}
                {selectedMatch && <p className="manual-dialog-match">Airtable match · {[selectedMatch.code, selectedMatch.name].filter(Boolean).join(" · ")}</p>}
                <button type="submit" className="manual-primary" disabled={busy}>Save recapture</button>
              </form>
            )}
            {error && <p className="manual-error" role="alert">{message(error)}</p>}
            <div className="manual-choice">
              {selectedStart &&
                <button type="button" disabled={busy} onClick={() => saveBoundary()}>Remove start</button>}
              <button type="button" disabled={busy} onClick={() => setSelected(undefined)}>Close</button>
            </div>
          </>
        )}
      </dialog>
    </main>
  );
}
