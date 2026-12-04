import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { GameOverlay } from "./components/GameOverlay";
import { blackBox } from "./features/diagnostics/blackBox";
import { IncomingCallWindow } from "./features/voice/IncomingCallWindow";
import { installGlobalAppGuards } from "./utils/appGuards";
import "./index.css";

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
  </React.StrictMode>
);
