import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { DispatchPage } from "./dispatch";
import "./styles.css";
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {window.location.pathname.replace(/\/$/, "") === "/dispatch" ? (
      <DispatchPage />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
