import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { AuthGate, installGatewayAuth } from "./security";
installGatewayAuth();
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./index.css";

const tree = (
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter future={{v7_startTransition:true}}>
        <AuthGate><App /></AuthGate>
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>
);

ReactDOM.createRoot(document.getElementById("root")!).render(tree);
