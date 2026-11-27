import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/app.css";
import { App } from "./App";
import { saveConnectionSettings } from "./api/client";
import { detectDesktopShell } from "./lib/desktopShell";

async function boot() {
  const shell = await detectDesktopShell();
  if (shell?.paired) {
    // The desktop shell owns pairing and injects the token: same origin, no token here.
    saveConnectionSettings({ baseUrl: "", token: "", demoMode: false });
  } else if ("serviceWorker" in navigator && import.meta.env.PROD) {
    // The desktop app updates its bundle itself; a service worker would pin stale files.
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    });
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

void boot();
