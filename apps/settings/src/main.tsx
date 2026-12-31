import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { DispatchPage } from "./dispatch";
import "./styles.css";
const ManualUpload = React.lazy(() => import("./manual-upload").then(module => ({ default: module.ManualUpload })));
const pathname = window.location.pathname.replace(/\/$/, "");
const upload = /^\/upload\/([a-f0-9-]{36})$/.exec(pathname);
if (upload) document.documentElement.removeAttribute("data-theme");
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {upload?.[1] ? <ManualUpload id={upload[1]} /> : pathname === "/dispatch" || pathname === "/dispatch/records" ? (
      <DispatchPage records={pathname === "/dispatch/records"} />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
