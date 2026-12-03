import type { MouseEvent } from "react";
import { commands } from "../../generated/bindings";
import { formatBriefingError, isTauriRuntime } from "./briefingModel";

export function followReviewLink(
  event: MouseEvent<HTMLAnchorElement>,
  onError: (message: string) => void,
) {
  if (!isTauriRuntime()) return;
  event.preventDefault();
  void commands
    .openReviewUrl(event.currentTarget.href)
    .catch((e) => onError(formatBriefingError(e)));
}
