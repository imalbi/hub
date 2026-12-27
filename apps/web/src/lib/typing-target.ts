/** True when a key pressed on `target` is text: page shortcuts stay quiet. */
export function isTypingTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]') !==
      null
  );
}
