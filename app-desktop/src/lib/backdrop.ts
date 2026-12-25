// Props for a modal's dark backdrop: a press ON the backdrop itself (not on the
// dialog inside it) closes the dialog. It listens to mousedown, not click: selecting
// text inside the dialog and releasing the mouse outside must not close it.
import type { MouseEvent } from 'react';

export function backdropClose(onClose: () => void): { onMouseDown: (e: MouseEvent) => void } {
  return {
    onMouseDown: (e) => {
      if (e.target === e.currentTarget) onClose();
    },
  };
}
