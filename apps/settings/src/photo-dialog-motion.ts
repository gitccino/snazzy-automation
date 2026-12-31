import { motionTokensV2 as tokens } from "./components/arc/motion-tokens";

export function photoPanelMotion(reduced: boolean | null) {
  const hidden = { opacity: 0, transform: "scale(.94)" };
  return {
    initial: reduced ? false as const : hidden,
    animate: { opacity: 1, transform: reduced ? "none" : "scale(1)" },
    exit: { ...hidden, transition: { duration: reduced ? 0 : tokens.duration.exit } },
    transition: {
      duration: reduced ? 0 : tokens.duration.standard,
      ease: tokens.ease.enter,
      delay: reduced ? 0 : tokens.stagger.item,
    },
  };
}

export function photoBackdropMotion(reduced: boolean | null) {
  return {
    initial: reduced ? false as const : { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    transition: { duration: reduced ? 0 : tokens.duration.standard },
  };
}
