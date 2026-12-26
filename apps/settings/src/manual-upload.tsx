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
  manual_qr_history: "Earlier QR history needs checking before this batch can be prepared.",
  manual_mixed_qr: "This batch contains a QR marker. Remove it before scanning again.",
};

function message(code: string) {
  return errors[code] ?? "The upload could not continue. Try again or ask the batch owner to check it.";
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
  const dialog = useRef<HTMLDialogElement>(null);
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

  async function change(command: "save" | "review" | "done" | "cancel", starts?: ManualStart[]) {
    if (!batch || busy) return false;
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: command, revision: batch.revision, ...(starts ? { starts } : {}) }),
      });
      const data = await response.json() as ManualBatchView & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "unavailable");
      setBatch(data);
      if (command === "review" || command === "done") setReview(true);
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
  const canFinish = batch?.state === "reviewed" && Boolean(batch.groups?.length);
  const status: Partial<Record<ManualBatchView["state"], string>> = {
    preparing: "Preparing photos…",
    empty: "There are no new photos.",
    failed: "Photo preparation stopped.",
    applying: "Saving groups to Airtable…",
    done: "Upload complete.",
    cancelled: "Batch cancelled. Send /upload in LINE to scan again.",
  };

  function edit() {
    setHighlight(batch?.groups?.filter(group => group.error) ?? []);
    setReview(false);
  }

  return (
    <main className="manual-upload">
      <header className="manual-heading">
        <h1>{showingReview ? "Review upload" : "Group photos"}</h1>
        {batch?.count ? <p>{batch.count} photos</p> : null}
      </header>
      {error && <p role="alert" className="manual-error">{message(error)}</p>}
      {!batch && !error && <p role="status">Opening the batch…</p>}
      {batch?.error && <p role="alert" className="manual-error">{message(batch.error)}</p>}
      {batch && status[batch.state] && <p role="status">{status[batch.state]}</p>}
      {batch && editable && !showingReview && (
        <>
          <p>Tap the first photo of a product to choose an action.</p>
          <ol className="manual-photos">
            {Array.from({ length: batch.count }, (_, position) => {
              const start = batch.starts.find(item => item.position === position);
              const dimmed = highlight.length > 0 && !highlight.some(group => {
                const end = group.start.position + group.count;
                return position >= (group.error === "first_photo" ? 0 : group.start.position) && position < end;
              });
              return <li key={position} className={dimmed ? "manual-dimmed" : undefined}>
                <button className="manual-photo" type="button"
                  aria-label={`Photo ${position + 1}${start ? `, ${actions[start.action]} group start` : ""}`}
                  data-start={Boolean(start)} onClick={() => choosePhoto(position)}>
                  <img src={`${endpoint}/photo/${position}`} alt="" loading="lazy" />
                  <span>{position + 1}{start && ` · ${actions[start.action]}`}</span>
                </button>
              </li>;
            })}
          </ol>
        </>
      )}
      {batch?.groups && showingReview && (
        <ol className="manual-review-list">
          {batch.groups.map(group => (
            <li key={group.start.position} className={group.error ? "manual-review-error" : undefined}>
              <img src={`${endpoint}/photo/${group.start.position}`} alt="" loading="lazy" />
              <div>
                <strong>{actions[group.start.action]}</strong>
                <p>Photos {group.start.position + 1}–{group.start.position + group.count}</p>
                {group.start.action === "recapture" && <p>{group.start.code}</p>}
                {group.match && <p>Airtable match · {[group.match.code, group.match.name].filter(Boolean).join(" · ")}</p>}
                <p className={group.error ? "manual-error" : undefined}>{group.error ? message(group.error) : group.start.action === "ignore" ? "Ignored" : batch.state === "done" ? "Saved" : "Ready"}</p>
              </div>
              {group.match?.image && <img src={group.match.image} alt="Matched Airtable product" loading="lazy" referrerPolicy="no-referrer" />}
            </li>
          ))}
        </ol>
      )}
      {batch && (editable || ["failed", "retry", "applying"].includes(batch.state)) && (
        <footer className="manual-actions">
          {editable && showingReview && <button type="button" onClick={edit}>Edit</button>}
          {editable && !showingReview && <button type="button" className="manual-primary" disabled={busy} onClick={() => change("review")}>Review</button>}
          {editable && showingReview && <button type="button" className="manual-primary" disabled={busy || !canFinish} onClick={() => change("done")}>Done</button>}
          {["retry", "applying"].includes(batch.state) &&
            <button type="button" className="manual-primary" disabled={busy} onClick={() => change("done")}>{batch.state === "retry" ? "Retry" : "Check progress"}</button>}
          {(batch.state === "failed" || (editable && !showingReview)) && !confirmCancel &&
            <button type="button" onClick={() => setConfirmCancel(true)}>Cancel batch</button>}
          {confirmCancel && <>
            <p>Release these photos for a new scan?</p>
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
            <div className="manual-choice">
              <button type="button" disabled={busy} onClick={() => saveBoundary({ position: selected, action: "new" })}>New</button>
              <button type="button" disabled={busy} onClick={() => setAction("recapture")}>Recapture</button>
              <button type="button" disabled={busy} onClick={() => saveBoundary({ position: selected, action: "ignore" })}>No</button>
            </div>
            {action === "recapture" && (
              <form onSubmit={event => {
                event.preventDefault();
                saveBoundary({ position: selected, action: "recapture", code: code.trim().toUpperCase() });
              }}>
                <label>Existing product code <input maxLength={64} value={code} onChange={event => setCode(event.target.value)} placeholder="A-123" /></label>
                {code.trim() && !/^A-[1-9]\d*$/i.test(code.trim()) && <p className="manual-error">{errors.code_invalid}</p>}
                <button type="submit" disabled={busy}>Save recapture</button>
              </form>
            )}
            {error && <p className="manual-error" role="alert">{message(error)}</p>}
            <div className="manual-choice">
              {batch?.starts.some(start => start.position === selected) &&
                <button type="button" disabled={busy} onClick={() => saveBoundary()}>Remove start</button>}
              <button type="button" disabled={busy} onClick={() => setSelected(undefined)}>Close</button>
            </div>
          </>
        )}
      </dialog>
    </main>
  );
}
