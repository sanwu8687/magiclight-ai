import "./styles/global.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { useEditorUiStore } from "./store/uiStore";
import { useStudioStore } from "./studio/store/useStudioStore";

// Always boot into the unified OpenTake Studio shell when launching interactively
// (keeps unit tests on uiStore.ts untouched with default "home").
try {
  document.documentElement.classList.add("ml-theme");
  useStudioStore.getState().setStudioShellActive(true);
  const current = useEditorUiStore.getState().view;
  if (current === "home") {
    useEditorUiStore.getState().setView("studio");
  }
} catch {
  // ignore
}

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
