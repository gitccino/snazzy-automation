import { Fragment, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type TouchEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { Check, Minus } from "lucide-react";
import { motionTokensV2 as tokens } from "./components/arc/motion-tokens";
import { choices, PhotoActionIcon } from "./photo-gesture";
import { photoBackdropMotion, photoPanelMotion } from "./photo-dialog-motion";

type Action = typeof choices[number]["action"];
const menuChoices = [...choices, { action: "remove", label: "Remove start" }] as const;

function touchedChoice(event: TouchEvent<HTMLDivElement>) {
  // Touch events stay on the initial button even after the finger moves away.
  const { clientX, clientY } = event.changedTouches[0]!;
  const button = document.elementFromPoint(clientX, clientY)?.closest("button:enabled");
  return button instanceof HTMLButtonElement && event.currentTarget.contains(button) ? button : null;
}

export function PhotoMenuChoices({ selected, busy, recaptureRef, onChoose }: {
  selected?: Action;
  busy: boolean;
  recaptureRef: Ref<HTMLButtonElement>;
  onChoose: (action: Action | "remove") => void;
}) {
  const reduced = useReducedMotion();
  const sliding = useRef(false);
  const [active, setActive] = useState<{ action: string; top: number; height: number } | null>(null);
  function highlight(button: HTMLButtonElement | null) {
    if (!button || button.disabled) setActive(null);
    else if (button.value !== active?.action)
      setActive({ action: button.value, top: button.offsetTop, height: button.offsetHeight });
  }

  return (
    <div className="manual-menu-choices"
      onPointerLeave={event => { if (event.pointerType === "mouse") highlight(null); }}
      onTouchStart={event => {
        const button = event.touches.length === 1 ? touchedChoice(event) : null;
        sliding.current = !!button;
        highlight(button);
      }}
      onTouchMove={event => { if (sliding.current) highlight(touchedChoice(event)); }}
      onTouchCancel={() => { sliding.current = false; highlight(null); }}
      onTouchEnd={event => {
        // Suppress the browser's follow-up tap on the original row.
        event.preventDefault();
        const button = sliding.current && !event.touches.length ? touchedChoice(event) : null;
        sliding.current = false;
        highlight(null);
        button?.click();
      }}>
      <AnimatePresence>
        {active && <motion.span aria-hidden className="manual-menu-highlight"
          data-danger={active.action === "remove"} data-selected={active.action === selected}
          style={{ height: active.height }}
          initial={{ opacity: 0, transform: `translateY(${active.top}px)` }}
          animate={{ opacity: 1, transform: `translateY(${active.top}px)` }}
          exit={{ opacity: 0 }}
          transition={reduced ? { duration: 0 } : {
            transform: tokens.spring.snappy, opacity: { duration: tokens.duration.instant },
          }} />}
      </AnimatePresence>
      {menuChoices.map(({ action, label }) => {
        const remove = action === "remove";
        if (remove && !selected) return null;
        return (
          <Fragment key={action}>
            {remove && <hr />}
            <button className={remove ? "manual-menu-choice manual-danger" : "manual-menu-choice"}
              ref={action === "recapture" ? recaptureRef : undefined}
              value={action} disabled={busy} aria-pressed={remove ? undefined : action === selected}
              data-highlighted={active?.action === action || undefined}
              onPointerEnter={event => { if (event.pointerType === "mouse") highlight(event.currentTarget); }}
              onFocus={event => { if (event.currentTarget.matches(":focus-visible")) highlight(event.currentTarget); }}
              onBlur={() => highlight(null)}
              onClick={() => onChoose(action)}>
              {remove ? <Minus /> : <PhotoActionIcon action={action} />}
              {label}
              {action === selected && <Check className="ml-auto" />}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

type PhotoMenuProps = {
  anchor: HTMLButtonElement;
  position: number;
  src: string;
  busy: boolean;
  children: ReactNode;
};

const inset = 12;
const gap = 12;
const minPhoto = 64;
// Reserve room for the form plus one line of validation without adding
// blank space inside the card as the user types "A-", then "A-1".
const recaptureHeight = 149;

// Remember the panel's opening position in visual viewport coordinates.
// Keyboard panning must not make the menu follow the tile or switch sides.
type Placement = {
  width: number;
  x: number;
  y: number;
  photoSize: number;
  beside: boolean;
  below: boolean;
  panelTop: number;
};

function placeMenu(anchor: HTMLButtonElement, menu: HTMLDivElement, panel: HTMLDivElement, preview: HTMLDivElement,
  opening?: Placement): Placement {
  const view = window.visualViewport;
  const left = (view?.offsetLeft ?? 0) + inset;
  const top = (view?.offsetTop ?? 0) + inset;
  const width = (view?.width ?? window.innerWidth) - 2 * inset;
  const height = (view?.height ?? window.innerHeight) - 2 * inset;
  const panelHeight = Math.max(panel.offsetHeight, recaptureHeight);
  if (!opening || opening.width !== width) {
    const tile = anchor.getBoundingClientRect();
    const x = tile.left + tile.width / 2 - left;
    const y = tile.top + tile.height / 2 - top;
    const below = y < height / 2;
    // Large tiles need a larger destination. Keep the stacked layout when it fits.
    const photoSize = Math.min(width, Math.max(224, Math.round(tile.width * 1.25)));
    const stackedRoom = height - gap - panelHeight;
    const sideRoom = Math.min(height, width - gap - panel.offsetWidth);
    const beside = stackedRoom < photoSize && sideRoom > stackedRoom && sideRoom >= minPhoto;
    const photoTop = Math.max(0, Math.min(y - photoSize / 2, height - photoSize));
    const panelTop = below ? Math.min(photoTop + photoSize + gap, height - panelHeight)
      : Math.max(0, photoTop - gap - panelHeight);
    opening = { width, x, y, photoSize, beside, below, panelTop };
  }
  const { x, y, photoSize, beside, below, panelTop } = opening;
  const compact = height < recaptureHeight + gap + minPhoto && width >= 280;
  const horizontal = beside || compact;
  const panelLeft = horizontal && x > width / 2;
  const extraWidth = horizontal ? gap + panel.offsetWidth : 0;
  const previewWidth = horizontal ? Math.min(photoSize, width - extraWidth, height) : photoSize;
  const menuWidth = previewWidth + extraWidth;
  const photoLeft = x - previewWidth / 2;
  const menuLeft = Math.max(0, Math.min(photoLeft - (panelLeft ? extraWidth : 0), width - menuWidth));
  menu.style.width = menuWidth + "px";
  menu.style.left = left + menuLeft + "px";
  if (horizontal) {
    menu.style.flexDirection = panelLeft ? "row-reverse" : "row";
    panel.style.transformOrigin = panelLeft ? "right center" : "left center";
    panel.style.maxHeight = height + "px";
    preview.style.width = previewWidth + "px";
    const rowHeight = Math.max(previewWidth, panel.offsetHeight);
    menu.style.top = top + Math.max(0, Math.min(y - rowHeight / 2, height - rowHeight)) + "px";
    return opening;
  }
  menu.style.flexDirection = below ? "column" : "column-reverse";
  panel.style.transformOrigin = `${x - menuLeft - panel.offsetLeft}px ${below ? "top" : "bottom"}`;
  panel.style.maxHeight = Math.max(0, height - gap - minPhoto) + "px";
  // Shrink the photo before moving the input, leaving room for the actions.
  const space = Math.max(0, height - panelHeight);
  const offset = Math.min(panelTop, below ? space : space - gap - minPhoto);
  const size = Math.max(0, Math.min(menuWidth, (below ? offset : space - offset) - gap));
  preview.style.width = size + "px";
  menu.style.top = top + Math.max(0, below ? offset - size - gap : offset) + "px";
  return opening;
}

function PhotoMenuSurface({ anchor, position, src, busy, children }: PhotoMenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const photoButton = useRef<HTMLButtonElement>(null);
  const notch = useRef<HTMLHeadingElement>(null);
  const present = useIsPresent();
  const reduced = useReducedMotion();

  useLayoutEffect(() => {
    let opening: Placement | undefined;
    const update = () => {
      if (menu.current && panel.current && preview.current)
        opening = placeMenu(anchor, menu.current, panel.current, preview.current, opening);
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(panel.current!);
    const view = window.visualViewport;
    view?.addEventListener("scroll", update);
    view?.addEventListener("resize", update);
    window.addEventListener("resize", update);
    anchor.dataset.previewing = "true";
    return () => {
      observer?.disconnect();
      view?.removeEventListener("scroll", update);
      view?.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
      delete anchor.dataset.previewing;
    };
  }, [anchor]);

  useLayoutEffect(() => {
    const photo = photoButton.current!;
    const title = notch.current!;
    if (reduced || !photo.animate) return;
    // Saving a boundary can move the tile into another row before the return trip.
    const tile = (anchor.querySelector(".manual-photo-frame") ?? anchor).getBoundingClientRect();
    const box = photo.getBoundingClientRect();
    if (!box.width || !tile.width) return;
    const scale = tile.width / box.width;
    const dx = tile.left + tile.width / 2 - box.left - box.width / 2;
    const dy = tile.top - box.top;
    const origin = `translate(${dx}px, ${dy}px) scale(${scale})`;
    const transform = present ? [origin, "none"] : ["none", origin];
    const timing: KeyframeAnimationOptions = {
      duration: 1000 * (present ? tokens.spring.smooth.visualDuration : tokens.duration.standard),
      easing: `cubic-bezier(${tokens.ease.standard.join(",")})`,
      fill: "both",
    };
    const animation = photo.animate({ transform }, timing);
    const label = title.animate({ transform, opacity: present ? [0, 1] : [1, 0] }, timing);
    return () => {
      animation.cancel();
      label.cancel();
    };
  }, [anchor, present, reduced]);

  return (
    <Dialog.Content className="manual-menu" ref={menu} aria-describedby={undefined}
      style={{ pointerEvents: "none" }}
      onOpenAutoFocus={event => {
        event.preventDefault();
        (panel.current?.querySelector("input") ?? menu.current)?.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        anchor.focus({ preventScroll: true });
      }}>
      <div className="manual-menu-preview" ref={preview}>
        <Dialog.Close asChild disabled={busy}>
          <button ref={photoButton} className="manual-menu-photo" aria-label="Return to photos">
            <img src={src} alt="" draggable={false} />
          </button>
        </Dialog.Close>
        <Dialog.Title ref={notch} className="manual-menu-header"><span>Photo</span> {position + 1}</Dialog.Title>
      </div>
      <motion.div ref={panel} className="manual-menu-panel" {...photoPanelMotion(reduced)}>
        {children}
      </motion.div>
    </Dialog.Content>
  );
}

export function PhotoMenu({ selection, onDismiss, ...props }: Omit<PhotoMenuProps, "anchor" | "position"> & {
  selection?: Pick<PhotoMenuProps, "anchor" | "position">;
  onDismiss: () => void;
}) {
  const reduced = useReducedMotion();
  return (
    <Dialog.Root open={!!selection} onOpenChange={open => { if (!open && !props.busy) onDismiss(); }}>
      <AnimatePresence>
        {selection && <Dialog.Portal key={selection.position} forceMount>
          <Dialog.Overlay asChild>
            <motion.div className="manual-menu-backdrop" {...photoBackdropMotion(reduced)} />
          </Dialog.Overlay>
          <PhotoMenuSurface {...selection} {...props} />
        </Dialog.Portal>}
      </AnimatePresence>
    </Dialog.Root>
  );
}
