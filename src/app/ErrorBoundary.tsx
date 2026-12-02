import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "予期しない UI エラーが発生しました。",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[GitBrief] React ErrorBoundary caught error:", error.name, error.message, {
      componentStack: info.componentStack,
    });
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-screen flex-col items-center justify-center gap-3 bg-[var(--gb-bg)] p-6 text-center text-[var(--gb-fg)]">
          <div className="rounded-lg border border-[var(--gb-error)]/40 bg-[var(--gb-surface)] p-5 shadow-lg">
            <h1 className="text-sm font-semibold text-[var(--gb-error)]">
              画面の描画中にエラーが発生しました
            </h1>
            <p className="mt-2 font-mono text-xs text-[var(--gb-muted)]">{this.state.message}</p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="mt-4 rounded bg-[var(--gb-primary)] px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
            >
              再試行
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

let globalHandlersInstalled = false;

export function installGlobalErrorHooks() {
  if (globalHandlersInstalled || typeof window === "undefined") {
    return;
  }
  globalHandlersInstalled = true;

  window.addEventListener("error", (event) => {
    console.error("[GitBrief] Unhandled window error:", event.message, {
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason instanceof Error ? event.reason.message : String(event.reason);
    console.error("[GitBrief] Unhandled promise rejection:", reason);
  });
}
