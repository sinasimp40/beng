import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

function dismissPreloader() {
  const windowWithPreloader = window as typeof window & { __dismissPreloader?: () => void; __preloaderFallbackTimer?: number };
  windowWithPreloader.__dismissPreloader?.();
  if (windowWithPreloader.__preloaderFallbackTimer) window.clearTimeout(windowWithPreloader.__preloaderFallbackTimer);
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<App />);
}
