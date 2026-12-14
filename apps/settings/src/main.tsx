import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { DispatchPage } from "./dispatch";
import "./styles.css";
const pathname = window.location.pathname.replace(/\/$/, "");
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {pathname === "/dispatch" || pathname === "/dispatch/records" ? (
      <DispatchPage records={pathname === "/dispatch/records"} />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
