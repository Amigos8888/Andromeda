import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { blackBox } from "./features/diagnostics/blackBox";
import { installGlobalAppGuards } from "./utils/appGuards";
import "./index.css";

const App = lazy(() => import("./App"));
const GameOverlay = lazy(() =>
  import("./components/GameOverlay").then((m) => ({ default: m.GameOverlay }))
);
const IncomingCallWindow = lazy(() =>
  import("./features/voice/IncomingCallWindow").then((m) => ({
    default: m.IncomingCallWindow,
  }))
);

installGlobalAppGuards();

const isOverlayRoute = window.location.hash.startsWith("#/overlay");
const isIncomingCallRoute = window.location.hash.startsWith("#/incoming-call");
if (isOverlayRoute || isIncomingCallRoute) {
  document.documentElement.classList.add("overlay-mode");
  blackBox.start(undefined, {
    skipStartupSnapshot: true,
    windowLabel: isOverlayRoute ? "overlay" : "incoming-call",
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isOverlayRoute ? (
        <ErrorBoundary mode="overlay">
          <GameOverlay />
        </ErrorBoundary>
      ) : isIncomingCallRoute ? (
        <ErrorBoundary mode="overlay">
          <IncomingCallWindow />
        </ErrorBoundary>
      ) : (
        <ErrorBoundary mode="app">
          <App />
        </ErrorBoundary>
      )}
    </Suspense>
  </React.StrictMode>
);
