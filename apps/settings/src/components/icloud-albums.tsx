import React, { useEffect, useRef, useState } from "react";
import type { Album } from "../../../../src/line/album-lookup";
import type { ICloudAlbumAction, ICloudAlbumInspection, SettingsView } from "../../../../src/settings/schema";
import { AlbumDateRangePicker, BangkokCutoffPicker, isValidAlbumRange } from "./date-time-picker";
import { toBangkok } from "../fields";
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui";

type Metadata = Pick<Album, "name" | "startDate" | "endDate">;
const emptyMetadata: Metadata = { name: "", startDate: null, endDate: null };
const rangeLabel = (album: Metadata) => album.startDate ? `${album.startDate} to ${album.endDate}` : "No date range";
const metadata = (album: Metadata | null | undefined): Metadata =>
  album ? { name: album.name, startDate: album.startDate, endDate: album.endDate } : emptyMetadata;
const cutoffLabel = (instant: string) => toBangkok(instant).replace("T", " ") + " Bangkok time";
const messages: Record<string, string> = {
  revision_conflict: "Settings changed while this form was open. Reload to review the latest values.",
  unauthorized: "Sign in through Cloudflare Access and try again.",
  invalid_settings: "Check the album fields and try again.",
  settings_unavailable: "Settings are temporarily unavailable. Try again.",
};

class AlbumRequestError extends Error {
  constructor(readonly code: string, detail?: string) {
    super(detail ?? messages[code] ?? "Could not complete the album request. Check the share link and try again.");
  }
}
async function action<T>(name: ICloudAlbumAction, input: object): Promise<T> {
  const res = await fetch(`/api/settings/icloud-albums/${name}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({})) as {
    ok?: boolean; value?: T; code?: string; fieldErrors?: Record<string, string>;
  };
  if (!res.ok || !body.ok || body.value === undefined)
    throw new AlbumRequestError(body.code ?? (res.status === 401 || res.status === 403 ? "unauthorized" : ""),
      body.fieldErrors ? Object.values(body.fieldErrors).join(" ") : undefined);
  return body.value;
}

function AlbumError({ error, onReload }: { error: Error | null; onReload: () => void }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) ref.current?.focus();
  }, [error]);
  if (!error) return null;
  return <div>
    <p ref={ref} tabIndex={-1} role="alert" className="status-banner error">{error.message}</p>
    {error instanceof AlbumRequestError && error.code === "revision_conflict"
      && <Button variant="secondary" onClick={onReload}>Reload settings</Button>}
  </div>;
}

function MetadataFields({ value, nameLabel, onChange }: {
  value: Metadata; nameLabel: string; onChange: (value: Metadata) => void;
}) {
  return <>
    <label className="album-field">{nameLabel}
      <input type="text" maxLength={100} value={value.name} onChange={e => onChange({ ...value, name: e.target.value })} />
    </label>
    <AlbumDateRangePicker value={value} onChange={range => onChange({ ...value, ...range })} />
  </>;
}

type AlbumPanelProps = {
  view: SettingsView;
  onSaved: (view: SettingsView) => void;
  onReload: () => void;
  onDirty?: (dirty: boolean) => void;
};
type AlbumForm = {
  revision: number;
  outgoing: Metadata;
  incoming: Metadata;
  editId?: string;
  shareUrl: string;
  inspected: ICloudAlbumInspection | null;
  captureAfterUtc: string | null;
};

export function ICloudAlbums({ view, onSaved, onReload, onDirty }: AlbumPanelProps) {
  const [form, setForm] = useState<AlbumForm | null>(null);
  const [review, setReview] = useState(false);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState("");
  const formHead = useRef<HTMLHeadingElement>(null);
  const confirmationHead = useRef<HTMLHeadingElement>(null);
  const { record, activeICloudSourceId } = view;
  const albums = record.settings.ICLOUD_ALBUMS;
  const active = albums.find(album => album.sourceAlbumId === activeICloudSourceId);
  const hasForm = form !== null;
  const sameSource = !!form?.inspected && form.inspected.sourceAlbumId === activeICloudSourceId;
  const needsCutoff = !!form?.inspected && !form.inspected.isEmpty && !form.inspected.savedImport && !sameSource;
  const metadataOnly = !!form?.editId || sameSource;

  useEffect(() => {
    onDirty?.(hasForm);
    return () => onDirty?.(false);
  }, [hasForm, onDirty]);
  useEffect(() => {
    if (hasForm) formHead.current?.focus();
  }, [hasForm]);
  useEffect(() => {
    if (review) confirmationHead.current?.focus();
  }, [review]);

  function begin(album?: Album) {
    setStatus("");
    setError(null);
    setForm({
      revision: record.revision, editId: album?.sourceAlbumId,
      outgoing: metadata(active), incoming: metadata(album), shareUrl: "", inspected: null, captureAfterUtc: null,
    });
  }

  function update(patch: Partial<AlbumForm>) {
    setForm(current => current ? { ...current, ...patch } : current);
    setReview(false);
    setPaused(false);
    setError(null);
  }

  function cancel() {
    setForm(null);
    setReview(false);
    setPaused(false);
    setError(null);
  }

  async function inspect() {
    if (!form) return;
    setBusy(true);
    setError(null);
    try {
      const inspected = await action<ICloudAlbumInspection>("inspect", { shareUrl: form.shareUrl.trim() });
      update({
        inspected,
        incoming: inspected.mapping && form.inspected?.sourceAlbumId !== inspected.sourceAlbumId
          ? metadata(inspected.mapping) : form.incoming,
      });
    } catch (caught) {
      setError(caught as Error);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!form) return;
    setBusy(true);
    setError(null);
    const expectedRevision = form.revision;
    try {
      const next = form.editId
        ? await action<SettingsView>("edit", { expectedRevision, sourceAlbumId: form.editId, ...form.incoming })
        : await action<SettingsView>("switch", {
          expectedRevision, outgoing: sameSource ? form.incoming : form.outgoing,
          incoming: { ...form.incoming, shareUrl: form.shareUrl.trim() }, captureAfterUtc: form.captureAfterUtc,
        });
      onSaved(next);
      cancel();
      setStatus(metadataOnly ? "Album mapping saved." : "Active album changed. You can resume LINE commands.");
    } catch (caught) {
      setReview(false);
      setPaused(false);
      setError(caught as Error);
    } finally {
      setBusy(false);
    }
  }

  function reviewOrSave(event: React.FormEvent) {
    event.preventDefault();
    if (!form || busy) return;
    if (review) {
      if (paused) void save();
      return;
    }
    if (!metadataOnly && !form.inspected) return setError(new Error("Verify the new share link first."));
    const { incoming, outgoing } = form;
    if (!incoming.name.trim() || !isValidAlbumRange(incoming))
      return setError(new Error("Enter an album name and either both dates in order or no dates."));
    if (!metadataOnly && (!outgoing.name.trim() || !isValidAlbumRange(outgoing)))
      return setError(new Error("Enter the current album name and check both dates."));
    if (form.inspected && !form.inspected.isEmpty && !sameSource && !incoming.startDate)
      return setError(new Error("Enter the first and last dates photos were added to the new album."));
    if (needsCutoff && !form.captureAfterUtc)
      return setError(new Error("Choose a capture-time cutoff before reviewing this switch."));
    if (metadataOnly) return void save();
    setReview(true);
  }

  return <Card aria-labelledby="icloud-albums-title">
    <CardHeader>
      <CardTitle id="icloud-albums-title">iCloud Albums</CardTitle>
      <CardDescription>Manage album links and the dates used to find product photos.</CardDescription>
    </CardHeader>
    <CardContent>
      {!active && <p className="field-help">{activeICloudSourceId
        ? "The current upload source has no saved album mapping. Add its details when switching."
        : "No upload source could be identified. Check the iCloud configuration before switching."}</p>}
      {albums.length > 0 && <ul className="album-list">{albums.map(album => <li key={album.sourceAlbumId}>
        <div>
          <strong>{album.name}</strong>
          {album.sourceAlbumId === activeICloudSourceId && <span className="album-active">Active for uploads</span>}
          <p className="field-help">{rangeLabel(album)}</p>
          {album.url
            ? <a href={album.url} target="_blank" rel="noreferrer">Open iCloud album</a>
            : <p className="field-help">No share link</p>}
        </div>
        <Button variant="secondary" size="sm" disabled={hasForm} aria-label={`Edit ${album.name}`}
          onClick={() => begin(album)}>Edit</Button>
      </li>)}</ul>}
      <p role="status">{status}</p>
      {!form && <Button variant="primary" disabled={!activeICloudSourceId} onClick={() => begin()}>Switch album</Button>}
      {form && <form className="album-form" onSubmit={reviewOrSave}>
        <h3 tabIndex={-1} ref={formHead}>{form.editId ? "Edit album mapping" : "Switch album"}</h3>
        <AlbumError error={error} onReload={onReload} />
        <fieldset disabled={busy} className="album-form-fields">
          <div hidden={review} className="album-form-fields">
            {!form.editId && <>
              {!sameSource && <fieldset className="album-metadata">
                <legend>Current album</legend>
                <p className="field-help">Confirm the dates photos were added in Apple Photos. Leave both blank if the album is empty.</p>
                <MetadataFields nameLabel="Current album name" value={form.outgoing}
                  onChange={outgoing => update({ outgoing })} />
              </fieldset>}
              <label className="album-field">New album share link
                <input type="url" required value={form.shareUrl} onChange={e => update({
                  shareUrl: e.target.value, inspected: null, incoming: emptyMetadata, captureAfterUtc: null,
                })} />
              </label>
              <div className="footer-actions">
                <Button variant="secondary" onClick={() => void inspect()} disabled={!form.shareUrl.trim()}>Verify link</Button>
                {form.inspected && <span className="field-help">
                  {sameSource ? "This is the active album. Saving will update its mapping."
                    : form.inspected.isEmpty ? "Verified empty album." : "This album already contains photos."}
                </span>}
              </div>
            </>}
            {(form.editId || form.inspected) && <fieldset className="album-metadata">
              <legend>{form.editId ? "Photo-added dates and name" : "New album"}</legend>
              <MetadataFields nameLabel={form.editId ? "Album name" : "New album name"} value={form.incoming}
                onChange={incoming => update({ incoming })} />
            </fieldset>}
            {needsCutoff && <div className="album-metadata">
              <p>Existing photos captured strictly after the cutoff may be imported.</p>
              <BangkokCutoffPicker label="Capture-time cutoff" value={form.captureAfterUtc}
                onChange={captureAfterUtc => update({ captureAfterUtc })} />
            </div>}
            <div className="footer-actions">
              <Button type="submit" variant="primary" disabled={!form.editId && !form.inspected}>
                {busy ? "Working…" : metadataOnly ? "Save mapping" : "Review switch"}
              </Button>
              <Button variant="secondary" onClick={cancel}>Cancel</Button>
            </div>
          </div>
          {review && <div className="album-form-fields">
            <h4 tabIndex={-1} ref={confirmationHead}>Confirm album switch</h4>
            <dl className="album-review">
              <dt>New active album</dt><dd>{form.incoming.name}</dd>
              <dt>Outgoing album</dt><dd>{form.outgoing.name} · {rangeLabel(form.outgoing)}</dd>
              <dt>Capture-time cutoff</dt><dd>{form.inspected?.savedImport
                ? form.inspected.savedImport.cutoff
                  ? cutoffLabel(form.inspected.savedImport.cutoff.instant) : "Reuse previous setting (no cutoff)"
                : form.captureAfterUtc ? cutoffLabel(form.captureAfterUtc) : "No cutoff"}</dd>
              {form.inspected?.savedImport && <>
                <dt>Previous import checkpoint</dt><dd>{form.inspected.savedImport.checkpoint ?? "No checkpoint"}</dd>
              </>}
            </dl>
            <label className="check">
              <input type="checkbox" checked={paused} onChange={e => setPaused(e.target.checked)} />
              <span>I paused LINE commands and waited for queued and active uploads to finish.</span>
            </label>
            <div className="footer-actions">
              <Button variant="primary" type="submit" disabled={!paused}>{busy ? "Switching…" : "Confirm switch"}</Button>
              <Button variant="secondary" onClick={() => update({})}>Back</Button>
            </div>
          </div>}
        </fieldset>
      </form>}
    </CardContent>
  </Card>;
}

export function ManagedCutoff({ view, onSaved, onReload, onDirty }: AlbumPanelProps) {
  const sourceAlbumId = view.record.settings.ICLOUD_ACTIVE_SOURCE_ID!;
  const current = view.record.settings.ICLOUD_IMPORT_CUTOFFS?.[sourceAlbumId] ?? null;
  const album = view.record.settings.ICLOUD_ALBUMS.find(item => item.sourceAlbumId === sourceAlbumId);
  const [draft, setDraft] = useState<{ value: string | null; revision: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [saved, setSaved] = useState(false);
  const dirty = !!draft && draft.value !== (current?.instant ?? null);
  useEffect(() => {
    onDirty?.(dirty);
    return () => onDirty?.(false);
  }, [dirty, onDirty]);

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await action<SettingsView>("cutoff", {
        sourceAlbumId, expectedRevision: draft.revision, captureAfterUtc: draft.value,
      }));
      setDraft(undefined);
      setSaved(true);
    } catch (caught) {
      setError(caught as Error);
    } finally {
      setBusy(false);
    }
  }

  return <Card aria-labelledby="managed-cutoff-title">
    <CardHeader>
      <CardTitle id="managed-cutoff-title">Photo cutoff</CardTitle>
      <CardDescription>{album?.name ?? "Current upload album"} · Changing the cutoff makes only later captures eligible.</CardDescription>
    </CardHeader>
    <CardContent>
      <AlbumError error={error} onReload={onReload} />
      <fieldset disabled={busy} className="album-form-fields">
        <BangkokCutoffPicker label="Photo cutoff" value={draft ? draft.value : current?.instant ?? null}
          onChange={value => {
            setDraft(value === (current?.instant ?? null) ? undefined : { value, revision: draft?.revision ?? view.record.revision });
            setError(null);
            setSaved(false);
          }} />
        {dirty && <div className="footer-actions">
          <Button variant="primary" onClick={() => void save()}>{busy ? "Saving…" : "Save cutoff"}</Button>
          <Button variant="secondary" onClick={() => { setDraft(undefined); setError(null); }}>Discard</Button>
        </div>}
      </fieldset>
      {saved && <p role="status">Photo cutoff saved.</p>}
    </CardContent>
  </Card>;
}
