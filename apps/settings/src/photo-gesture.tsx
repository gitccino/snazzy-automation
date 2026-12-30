import { useEffect, useRef, useState, type ReactNode, type PointerEvent } from "react";
import { AnimatePresence, motion, motionValue, useReducedMotion } from "motion/react";
import { motionTokensV2 as tokens } from "./components/arc/motion-tokens";

export const choices = [
  { action: "new", label: "New" },
  { action: "recapture", label: "Recapture" },
  { action: "ignore", label: "Ignore" },
] as const;
type Choice = typeof choices[number]["action"];

export function PhotoActionIcon({ action }: { action: Choice }) {
  return <span className="manual-action-icon" data-action={action} aria-hidden />;
}

const radius = 86;
const travelLimit = 16;
const activationDistance = 43;
const switchTolerance = 7;
const spread = Math.PI / 4;
const still = "translate(0px, 0px) scale(1)";

function layout(x: number, y: number, photo: DOMRect, gridLeft: number) {
  const viewport = window.visualViewport;
  const width = viewport?.width ?? window.innerWidth;
  const height = viewport?.height ?? window.innerHeight;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const labelTop = Math.max(top, y - 272);
  // Reserve the label line and a gap before fitting the enlarged icons.
  const fanTop = labelTop + 20 + 40 + 8;
  const inset = 38;
  const firstColumn = Math.abs(photo.left - gridLeft) < 1;
  // Keep a neutral zone under the thumb, even when the arc flattens at the top edge.
  const clearanceY = inset + travelLimit;
  if (firstColumn && y - top >= 2 * clearanceY) {
    const spacing = 60;
    const rise = 16;
    const cx = Math.max(left + inset + spacing, photo.left + photo.width / 2);
    const cy = Math.max(top + clearanceY, y - radius - rise);
    const lift = Math.min(34, cy - top - inset);
    return {
      x, y, labelTop, labelOnRight: true, atTop: labelTop === top,
      besideLabel: cy - inset - lift < fanTop, travel: lift,
      targets: choices.map((choice, index) => ({
        ...choice, x: cx + (index - 1) * spacing,
        y: index === 1 ? cy : Math.min(cy + rise, y - clearanceY),
        dx: 0, dy: -1, transform: motionValue(still),
      })),
    };
  }

  const right = x < left + width / 2;
  const labelOnRight = x < left + width / 3;
  const cy = Math.max(fanTop + inset, Math.min(y, top + height - inset));
  const clearance = (space: number) => Math.asin(Math.max(0, Math.min(1, space / (radius + travelLimit))));
  const tilt = Math.max(0, spread - clearance(cy - fanTop - inset))
    - Math.max(0, spread - clearance(top + height - inset - cy));
  const sideInset = Math.max(0, inset - radius * Math.cos(spread + Math.abs(tilt)));
  const cx = Math.max(left + sideInset, Math.min(x, left + width - sideInset));

  return {
    x, y, labelTop, labelOnRight, atTop: labelTop === top, besideLabel: false, travel: travelLimit,
    targets: choices.map((choice, index) => {
      const angle = tilt + (index - 1) * spread;
      const dx = (right ? 1 : -1) * Math.cos(angle);
      const dy = Math.sin(angle);
      return { ...choice, x: cx + radius * dx, y: cy + radius * dy, dx, dy,
        transform: motionValue(still) };
    }),
  };
}

type Menu = ReturnType<typeof layout>;
type Press = {
  id: number;
  button: HTMLButtonElement;
  x: number;
  y: number;
  timer: number;
  menu?: Menu;
  active?: Choice;
};

// Always measure from the resting centers. A moving hit area would chase the finger.
function targetAt(menu: Menu, previous: Choice | undefined, event: PointerEvent, updateMotion = false) {
  let nearest: Choice | undefined;
  let best = activationDistance;
  for (const target of menu.targets) {
    const distance = Math.hypot(event.clientX - target.x, event.clientY - target.y);
    const score = distance - (previous === target.action ? switchTolerance : 0);
    if (score <= best) {
      best = score;
      nearest = target.action;
    }
    if (updateMotion) {
      // Direct manipulation during the drag, independent of the entrance spring.
      const t = Math.max(0, Math.min(1, (radius - distance) / (radius - travelLimit)));
      const proximity = t * t * (3 - 2 * t);
      const travel = menu.travel * proximity;
      target.transform.set(`translate(${target.dx * travel}px, ${target.dy * travel}px) scale(${1 + .28 * proximity})`);
    }
  }
  return nearest;
}

export function PhotoGrid({ children, columns, onChoose }: {
  children: ReactNode;
  columns?: number;
  onChoose: (position: number, action: Choice) => void;
}) {
  const grid = useRef<HTMLOListElement>(null);
  const pending = useRef<Press | null>(null);
  const suppressClick = useRef(false);
  const [menu, setMenu] = useState<Menu>();
  const [active, setActive] = useState<Choice>();
  const reduced = useReducedMotion();

  function cancel() {
    const press = pending.current;
    if (!press) return;
    pending.current = null;
    clearTimeout(press.timer);
    if (press.menu) {
      delete press.button.dataset.lifted;
      setMenu(undefined);
      setActive(undefined);
    }
  }

  useEffect(() => {
    const list = grid.current!;
    // Keep native scrolling until the hold wins. Changing touch-action mid-gesture is too late.
    function preventPan(event: TouchEvent) {
      if (pending.current?.menu && event.cancelable) event.preventDefault();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") cancel();
    }
    list.addEventListener("touchmove", preventPan, { passive: false });
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    window.addEventListener("scroll", cancel);
    return () => {
      cancel();
      list.removeEventListener("touchmove", preventPan);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
      window.removeEventListener("scroll", cancel);
    };
  }, []);

  function begin(event: PointerEvent<HTMLOListElement>) {
    cancel();
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick.current = false;
    const button = (event.target as Element).closest<HTMLButtonElement>("button[data-position]");
    if (!button || button.disabled) return;
    button.setPointerCapture(event.pointerId);
    const press: Press = {
      id: event.pointerId, button, x: event.clientX, y: event.clientY,
      timer: window.setTimeout(() => {
        suppressClick.current = true;
        const gridLeft = grid.current!.getBoundingClientRect().left;
        press.menu = layout(press.x, press.y, button.getBoundingClientRect(), gridLeft);
        button.dataset.lifted = "true";
        setMenu(press.menu);
      }, 350),
    };
    pending.current = press;
  }

  function move(event: PointerEvent) {
    const press = pending.current;
    if (!press || press.id !== event.pointerId) return;
    if (press.menu) {
      const next = targetAt(press.menu, press.active, event, !reduced);
      if (next !== press.active) {
        press.active = next;
        setActive(next);
      }
    } else if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
      suppressClick.current = true;
      cancel();
    }
  }

  function release(event: PointerEvent) {
    const press = pending.current;
    if (!press || event.pointerId !== press.id) return;
    const choice = press.menu && targetAt(press.menu, press.active, event);
    cancel();
    if (choice) onChoose(Number(press.button.dataset.position), choice);
  }

  return <>
    <ol ref={grid} className="manual-photos" onPointerDown={begin} onPointerMove={move}
      style={columns ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined}
      onPointerUp={release} onPointerCancel={cancel} onLostPointerCapture={cancel}
      onContextMenu={event => { if (pending.current || suppressClick.current) event.preventDefault(); }}
      onClickCapture={event => {
        if (suppressClick.current && event.detail !== 0) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}>
      {children}
    </ol>
    <AnimatePresence>
      {menu && <motion.div aria-hidden="true" className="manual-wheel">
        <motion.div className="manual-wheel-backdrop"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0 : tokens.duration.fast }} />
        <motion.div className="manual-wheel-label" data-hint={!active} data-at-top={menu.atTop} data-beside={menu.besideLabel} style={{
          textAlign: menu.labelOnRight ? "right" : "left",
          top: menu.labelTop,
        }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0 : tokens.duration.instant }}>
          {menu.targets.find(item => item.action === active)?.label ?? "Slide to choose"}
        </motion.div>
        {menu.targets.map(({ action, x, y, transform }) => {
          const origin = `translate(${menu.x - x}px, ${menu.y - y}px) scale(0.9)`;
          return <motion.span key={action} className="manual-wheel-slot"
            style={{ left: x - 24, top: y - 24 }}
            initial={reduced ? false : { opacity: 0, transform: origin }}
            animate={{ opacity: 1, transform: still }}
            transition={reduced ? { duration: 0 } : {
              transform: { type: "spring", visualDuration: tokens.duration.standard, bounce: .22 },
              opacity: { duration: tokens.duration.instant },
            }}
            exit={{ opacity: 0, transform: reduced ? still : origin,
              transition: reduced ? { duration: 0 } : {
                transform: { type: "spring", visualDuration: tokens.duration.exit, bounce: 0 },
                opacity: { duration: tokens.duration.exit },
              } }}>
            <motion.span className="manual-wheel-item" data-action={action}
              data-active={active === action} style={{ transform }}>
              <PhotoActionIcon action={action} />
            </motion.span>
          </motion.span>;
        })}
      </motion.div>}
    </AnimatePresence>
  </>;
}
