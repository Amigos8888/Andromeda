import { Component, type ErrorInfo, type ReactNode } from "react";
import { FileArchive, Loader2, RefreshCw } from "lucide-react";
import { blackBox } from "../features/diagnostics/blackBox";
import {
  stopNativeScreenStream,
  stopSystemAudioLoopback,
} from "../services/tauriBridge";

interface ErrorBoundaryProps {
  mode?: "app" | "overlay";
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
  exporting: boolean;
  exportStatus: string | null;
  reloading: boolean;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = {
    hasError: false,
    message: "",
    exporting: false,
    exportStatus: null,
    reloading: false,
  };

  public static getDerivedStateFromError(
    error: Error
  ): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      message: error?.message || "Непредвиденная ошибка интерфейса",
    };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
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

  private handleExportDiagnostics = async (): Promise<void> => {
    if (this.state.exporting) return;
    this.setState({ exporting: true, exportStatus: null });
    try {
      const savedPath = await blackBox.exportZipArchive("crash");
      const fileName = savedPath.split(/[\\/]/).pop() ?? savedPath;
      this.setState({
        exportStatus: `Диагностика сохранена на Рабочий стол: ${fileName}`,
      });
    } catch (err) {
      this.setState({
        exportStatus:
          err instanceof Error
            ? `Ошибка сохранения: ${err.message}`
            : "Не удалось сохранить архив диагностики",
      });
    } finally {
      this.setState({ exporting: false });
    }
  };

  // Останавливаем нативные потоки захвата экрана и WASAPI loopback перед перезагрузкой WebView (Audit 12.5)
  private handleReload = async (): Promise<void> => {
    if (this.state.reloading) return;
    this.setState({ reloading: true });
    try {
      await Promise.allSettled([
        stopNativeScreenStream(),
        stopSystemAudioLoopback(),
      ]);
    } catch {
      // Игнорируем сбои при аварийной остановке
    }
    window.location.reload();
  };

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

          {this.state.exportStatus && (
            <div className="mt-3 rounded-xl border border-white/[0.08] bg-[#0d0f12] px-3 py-2 text-[11px] text-zinc-300">
              {this.state.exportStatus}
            </div>
          )}

          <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-center">
            <button
              type="button"
              disabled={this.state.exporting}
              onClick={() => void this.handleExportDiagnostics()}
              data-testid="crash-export-diagnostics-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.05] px-4 py-2 text-xs font-medium text-zinc-200 transition hover:bg-white/[0.1] disabled:opacity-50"
            >
              {this.state.exporting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Сборка архива...
                </>
              ) : (
                <>
                  <FileArchive className="h-3.5 w-3.5 text-[#3b82f6]" />
                  Сохранить диагностику (.zip)
                </>
              )}
            </button>
            <button
              type="button"
              disabled={this.state.reloading}
              onClick={() => void this.handleReload()}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#3b82f6] px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-500 disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  this.state.reloading ? "animate-spin" : ""
                }`}
              />
              Перезагрузить интерфейс
            </button>
          </div>
        </div>
      </div>
    );
  }
}
