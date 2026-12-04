import { Component, type ErrorInfo, type ReactNode } from "react";
import { blackBox } from "../features/diagnostics/blackBox";

interface ErrorBoundaryProps {
  mode?: "app" | "overlay";
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || "Непредвиденная ошибка интерфейса",
    };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Andromeda][ErrorBoundary]", error, info.componentStack);
    const componentStack = info.componentStack
      ? info.componentStack
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 8)
          .join(" <- ")
      : "";
    blackBox.logError("react_error_boundary", error, {
      mode: this.props.mode ?? "app",
      componentStack,
    });
  }

  public render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.mode === "overlay") {
      return (
        <div className="pointer-events-none h-screen w-screen select-none bg-transparent" />
      );
    }

    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center bg-[#0d0f12] p-6 text-zinc-100">
        <div className="w-full max-w-md rounded-2xl border border-white/[0.08] bg-[#14171c] p-6 text-center shadow-2xl">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-red-500/15 text-base font-bold text-red-400">
            Λ
          </div>
          <h2 className="mt-4 text-sm font-semibold text-zinc-100">
            Произошла ошибка интерфейса Andromeda
          </h2>
          <p className="mt-2 break-words font-mono text-[11px] text-zinc-400">
            {this.state.message}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-5 rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500"
          >
            Перезагрузить интерфейс
          </button>
        </div>
      </div>
    );
  }
}
