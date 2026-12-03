import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

export type ResizeDirection = Parameters<
  ReturnType<typeof getCurrentWindow>["startResizeDragging"]
>[0];

export type DesktopPlatform = "linux" | "macos" | "other";

export interface WindowChromeConfig {
  platform: DesktopPlatform;
  /** True on Tauri Linux (undecorated custom titlebar). */
  showCustomWindowControls: boolean;
  /** True on Tauri Linux when window is not maximized. */
  showCustomResizeHandles: boolean;
  /** True on Tauri Linux when window is not maximized (subtle 1px outer frame). */
  showOuterFrameBorder: boolean;
  /** True on Tauri macOS (Overlay titlebar reserves left padding for native traffic lights). */
  useMacOverlayPadding: boolean;
}

export function detectDesktopPlatform(userAgentOrPlatform?: string): DesktopPlatform {
  const source =
    userAgentOrPlatform ??
    (typeof navigator !== "undefined"
      ? `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`
      : "");
  if (/Mac|Macintosh|MacIntel/i.test(source)) {
    return "macos";
  }
  if (/Linux|X11/i.test(source)) {
    return "linux";
  }
  return "other";
}

export function resolveWindowChromeConfig(params: {
  tauriRuntime: boolean;
  platform: DesktopPlatform;
  isMaximized: boolean;
}): WindowChromeConfig {
  if (!params.tauriRuntime) {
    return {
      platform: params.platform,
      showCustomWindowControls: false,
      showCustomResizeHandles: false,
      showOuterFrameBorder: false,
      useMacOverlayPadding: false,
    };
  }

  if (params.platform === "macos") {
    return {
      platform: "macos",
      showCustomWindowControls: false,
      showCustomResizeHandles: false,
      showOuterFrameBorder: false,
      useMacOverlayPadding: true,
    };
  }

  const isUndecoratedLinux = params.platform === "linux";
  return {
    platform: params.platform,
    showCustomWindowControls: isUndecoratedLinux,
    showCustomResizeHandles: isUndecoratedLinux && !params.isMaximized,
    showOuterFrameBorder: isUndecoratedLinux && !params.isMaximized,
    useMacOverlayPadding: false,
  };
}

export function useDesktopWindowChrome(tauriRuntime: boolean) {
  const [platform] = useState<DesktopPlatform>(() => detectDesktopPlatform());
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    if (!tauriRuntime) return;
    let active = true;
    let unlisten: (() => void) | undefined;

    const appWindow = getCurrentWindow();
    const syncMaximized = () => {
      void appWindow
        .isMaximized()
        .then((next) => {
          if (active) setIsMaximized(next);
        })
        .catch(() => {});
    };

    syncMaximized();
    void appWindow
      .onResized(() => {
        syncMaximized();
      })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, [tauriRuntime]);

  const minimizeWindow = useCallback(() => {
    if (!tauriRuntime) return;
    void getCurrentWindow()
      .minimize()
      .catch(() => {});
  }, [tauriRuntime]);

  const toggleMaximizeWindow = useCallback(() => {
    if (!tauriRuntime) return;
    const appWindow = getCurrentWindow();
    void appWindow
      .toggleMaximize()
      .then(() => appWindow.isMaximized())
      .then((next) => setIsMaximized(next))
      .catch(() => {});
  }, [tauriRuntime]);

  const closeWindow = useCallback(() => {
    if (!tauriRuntime) return;
    void getCurrentWindow()
      .close()
      .catch(() => {});
  }, [tauriRuntime]);

  const startResize = useCallback(
    (direction: ResizeDirection) => {
      if (!tauriRuntime) return;
      void getCurrentWindow()
        .startResizeDragging(direction)
        .catch(() => {});
    },
    [tauriRuntime],
  );

  const config = resolveWindowChromeConfig({ tauriRuntime, platform, isMaximized });

  return {
    config,
    isMaximized,
    minimizeWindow,
    toggleMaximizeWindow,
    closeWindow,
    startResize,
  };
}

export interface WindowControlButtonsProps {
  isMaximized: boolean;
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function WindowControlButtons({
  isMaximized,
  onMinimize,
  onToggleMaximize,
  onClose,
}: WindowControlButtonsProps) {
  return (
    <div
      data-testid="window-controls"
      data-tauri-drag-region="false"
      className="ml-0.5 flex shrink-0 items-center gap-0.5 border-l border-[var(--gb-border)]/80 pl-1.5"
    >
      <button
        type="button"
        data-testid="window-minimize-btn"
        onClick={onMinimize}
        aria-label="ウィンドウを最小化"
        title="最小化"
        className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--gb-muted)] transition-colors hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
      >
        <Minus className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-testid="window-maximize-btn"
        onClick={onToggleMaximize}
        aria-label={isMaximized ? "ウィンドウを元のサイズに戻す" : "ウィンドウを最大化"}
        title={isMaximized ? "元のサイズに戻す" : "最大化"}
        className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--gb-muted)] transition-colors hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
      >
        {isMaximized ? (
          <Copy className="h-3 w-3 -scale-x-100" aria-hidden="true" />
        ) : (
          <Square className="h-3 w-3" aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        data-testid="window-close-btn"
        onClick={onClose}
        aria-label="ウィンドウを閉じる"
        title="閉じる"
        className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--gb-muted)] transition-colors hover:bg-[var(--gb-error)]/85 hover:text-white"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

interface ResizeHandleSpec {
  direction: ResizeDirection;
  className: string;
}

/**
 * Slim 4-edge + 4-corner invisible resize strips for undecorated Linux windows.
 * Right edge is kept strictly to 3px (z-40) so DiffMinimap clicks/drags and scrollbars
 * inside the viewport remain completely unobstructed.
 */
const RESIZE_HANDLE_SPECS: readonly ResizeHandleSpec[] = [
  { direction: "North", className: "z-40 top-0 left-2 right-2 h-[4px] cursor-n-resize" },
  { direction: "South", className: "z-40 bottom-0 left-2 right-2 h-[4px] cursor-s-resize" },
  { direction: "West", className: "z-40 left-0 top-2 bottom-2 w-[4px] cursor-w-resize" },
  { direction: "East", className: "z-40 right-0 top-2 bottom-2 w-[3px] cursor-e-resize" },
  { direction: "NorthWest", className: "z-[45] top-0 left-0 h-[7px] w-[7px] cursor-nw-resize" },
  { direction: "NorthEast", className: "z-[45] top-0 right-0 h-[6px] w-[6px] cursor-ne-resize" },
  { direction: "SouthWest", className: "z-[45] bottom-0 left-0 h-[7px] w-[7px] cursor-sw-resize" },
  { direction: "SouthEast", className: "z-[45] bottom-0 right-0 h-[7px] w-[7px] cursor-se-resize" },
];

export interface WindowResizeHandlesProps {
  onStartResize: (direction: ResizeDirection) => void;
}

export function WindowResizeHandles({ onStartResize }: WindowResizeHandlesProps) {
  return (
    <div data-testid="window-resize-handles" aria-hidden="true">
      {RESIZE_HANDLE_SPECS.map((spec) => (
        <button
          key={spec.direction}
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-testid={`window-resize-${spec.direction}`}
          data-tauri-drag-region="false"
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            onStartResize(spec.direction);
          }}
          className={`fixed border-0 bg-transparent p-0 select-none outline-none ${spec.className}`}
        />
      ))}
    </div>
  );
}
