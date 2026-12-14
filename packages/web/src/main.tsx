import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const isPillRoute =
  window.location.pathname === "/hud-pill" || window.location.hash === "#/hud-pill";

if (isPillRoute) {
  document.documentElement.classList.add("hud-pill-mode");
  document.body.classList.add("hud-pill-mode");
} else if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
