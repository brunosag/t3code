// Tutor's popup motion: fades in from 95% scale, 0.5rem toward its anchor, and leaves the
// same way, faster. The element itself carries Base UI's starting and ending styles.
export const POPUP_MOTION_CLASS =
  "motion-popup data-starting-style:scale-95 data-ending-style:scale-95 data-starting-style:opacity-0 data-ending-style:opacity-0 data-[side=top]:data-starting-style:translate-y-2 data-[side=top]:data-ending-style:translate-y-2 data-[side=bottom]:data-starting-style:-translate-y-2 data-[side=bottom]:data-ending-style:-translate-y-2 data-[side=left]:data-starting-style:translate-x-2 data-[side=left]:data-ending-style:translate-x-2 data-[side=inline-start]:data-starting-style:translate-x-2 data-[side=inline-start]:data-ending-style:translate-x-2 data-[side=right]:data-starting-style:-translate-x-2 data-[side=right]:data-ending-style:-translate-x-2 data-[side=inline-end]:data-starting-style:-translate-x-2 data-[side=inline-end]:data-ending-style:-translate-x-2";

// For a glass layer inside the popup: animating the popup itself would fade an ancestor of
// the glass, which drops its blur until the fade ends.
export const POPUP_INNER_MOTION_CLASS =
  "origin-(--transform-origin) motion-popup transition-[scale,opacity] in-data-starting-style:scale-95 in-data-ending-style:scale-95 in-data-starting-style:opacity-0 in-data-ending-style:opacity-0";

// For a glass wrapper around the popup.
export const POPUP_WRAPPER_MOTION_CLASS =
  "origin-(--transform-origin) motion-popup transition-[scale,opacity] has-data-starting-style:scale-95 has-data-ending-style:scale-95 has-data-starting-style:opacity-0 has-data-ending-style:opacity-0";
