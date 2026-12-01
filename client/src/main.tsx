import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { GameOverlay } from "./components/GameOverlay";
import "./index.css";

const isOverlayRoute = window.location.hash.startsWith("#/overlay");
if (isOverlayRoute) {
  document.documentElement.classList.add("overlay-mode");
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isOverlayRoute ? (
      <ErrorBoundary mode="overlay">
        <GameOverlay />
      </ErrorBoundary>
    ) : (
      <ErrorBoundary mode="app">
        <App />
      </ErrorBoundary>
    )}
  </React.StrictMode>
);
