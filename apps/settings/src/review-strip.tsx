import { useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronLeft, ChevronRight, Grid2X2, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { ManualGroup } from "../../../src/import/manual-types";
import { Button } from "./components/arc/button/button";
import { photoBackdropMotion, photoPanelMotion } from "./photo-dialog-motion";

const ReviewDialog = motion.create(Dialog.Content);
const ReviewBackdrop = motion.create(Dialog.Overlay);

type View = number | "all" | "match";

export function ReviewStrip({ group, endpoint, wide, badge, errorMessage }: {
  group: ManualGroup;
  endpoint: string;
  wide: boolean;
  badge: ReactNode;
  errorMessage?: string;
}) {
  const { start, count, match } = group;
  const unknownCode = group.error === "code_unknown" && start.action === "recapture" ? start.code : undefined;
  const warning = unknownCode ? `${unknownCode} not found` : errorMessage;
  const reduced = useReducedMotion();
  const first = start.position;
  const range = count === 1 ? `Photo ${first + 1}` : `Photos ${first + 1}–${first + count}`;
  const limit = wide ? 6 : 5;
  const [view, setView] = useState<View | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const close = useRef<HTMLButtonElement | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const src = (index: number) => `${endpoint}/photo/${first + index}`;

  function open(button: HTMLButtonElement, next: View) {
    if (view === null) trigger.current = button;
    else close.current?.focus({ preventScroll: true });
    setView(next);
  }

  function step(delta: number) {
    setView(index => typeof index === "number" ? (index + count + delta) % count : index);
  }

  function tile(index: number, more = 0) {
    return (
      <button key={index} className="manual-photo" type="button"
        aria-label={more ? `Show all ${count} photos, ${range}` : `View photo ${first + index + 1}`}
        onClick={event => open(event.currentTarget, more ? "all" : index)}>
        <span className="manual-photo-frame">
          <img src={src(index)} alt="" loading="lazy" draggable={false} />
          {more > 0 && <span className="manual-review-more">+{more}</span>}
        </span>
      </button>
    );
  }

  return (
    <li>
      <div className="manual-review-strip">
        {badge}
        {warning && (
          <span className="manual-review-warning manual-error">
            <span>{warning}</span>
          </span>
        )}
        <span className="manual-review-range">{range}</span>
        <div className="manual-review-tiles">
          {count <= limit ? Array.from({ length: count }, (_, i) => tile(i)) : (
            <>
              {Array.from({ length: limit - 3 }, (_, i) => tile(i))}
              {tile(limit - 3, count - limit + 1)}
              {tile(count - 2)}
              {tile(count - 1)}
            </>
          )}
        </div>
        {!unknownCode && (match || start.action === "recapture") && (
          <div className="manual-review-match">
            {match?.image && (
              <button type="button" aria-label="View matched Airtable product" onClick={event => open(event.currentTarget, "match")}>
                <img src={match.image} alt="Matched Airtable product" loading="lazy" referrerPolicy="no-referrer" />
              </button>
            )}
            {start.action === "recapture" && start.code && start.code !== match?.code && <span>{start.code}</span>}
            {match && <span><span className="sr-only">Airtable match · </span><strong>{match.code}</strong>{match.name && ` · ${match.name}`}</span>}
          </div>
        )}
      </div>
      <Dialog.Root open={view !== null} onOpenChange={open => { if (!open) setView(null); }}>
        <AnimatePresence>
          {view !== null && (
            <Dialog.Portal forceMount>
              <ReviewBackdrop className="manual-review-shade" {...photoBackdropMotion(reduced)} />
              <ReviewDialog className="manual-review-dialog" aria-describedby={undefined} {...photoPanelMotion(reduced)}
                onCloseAutoFocus={event => {
                  event.preventDefault();
                  trigger.current?.focus({ preventScroll: true });
                }}
                onKeyDown={event => {
                  if (event.key === "ArrowLeft") step(-1);
                  if (event.key === "ArrowRight") step(1);
                }}>
                <div className="manual-review-controls">
                  <Dialog.Title aria-live="polite">
                    {typeof view === "number" ? `Photo ${first + view + 1}` : view === "match" ? `Airtable match · ${match?.code}` : range}
                  </Dialog.Title>
                  {typeof view === "number" && count > 1 &&
                    <Button variant="secondary" iconOnly aria-label="Show group photos" onClick={event => open(event.currentTarget, "all")}><Grid2X2 size={18} /></Button>}
                  <Dialog.Close asChild>
                    <Button ref={close} variant="secondary" iconOnly aria-label="Close preview"><X size={18} /></Button>
                  </Dialog.Close>
                </div>
                {view === "all" && (
                  <div className="manual-review-grid">
                    {Array.from({ length: count }, (_, i) => tile(i))}
                  </div>
                )}
                {view === "match" && match?.image &&
                  <img className="manual-review-large" src={match.image} alt={match.name} referrerPolicy="no-referrer" />}
                {typeof view === "number" && (
                  <>
                    <img className="manual-review-large" src={src(view)} alt="" draggable={false}
                      onTouchStart={event => {
                        const point = event.touches[0];
                        touch.current = event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null;
                      }}
                      onTouchEnd={event => {
                        if (!touch.current) return;
                        const point = event.changedTouches[0];
                        const dx = point.clientX - touch.current.x;
                        const dy = point.clientY - touch.current.y;
                        touch.current = null;
                        if (Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
                      }} />
                    <div className="manual-review-controls">
                      {count > 1 && <Button variant="secondary" iconOnly aria-label="Previous photo" onClick={() => step(-1)}><ChevronLeft size={18} /></Button>}
                      {badge}
                      <span className="manual-review-range">{view + 1} of {count}</span>
                      {count > 1 && <Button variant="secondary" iconOnly aria-label="Next photo" onClick={() => step(1)}><ChevronRight size={18} /></Button>}
                    </div>
                  </>
                )}
              </ReviewDialog>
            </Dialog.Portal>
          )}
        </AnimatePresence>
      </Dialog.Root>
    </li>
  );
}
