import "@ui-sdk/core/web.css";
import "./styles.css";
import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { httpApi } from "./api.ts";

// Lets a browser's own agent read the fields and press the buttons by name (WebMCP).
// The one step it may not take is asking a wallet for a signature: a person does that.
registerTools(createAgent({ allow: (step) => !step.confirm }), { allow: () => true });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={httpApi} path={window.location.pathname} />
  </StrictMode>,
);
