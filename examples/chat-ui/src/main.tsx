import { createRoot } from "react-dom/client";
import { ChatPage } from "./chat";
import { SettingsPage } from "./settings";
import "./app.css";

createRoot(document.getElementById("root")!).render(
  location.pathname === "/settings" ? <SettingsPage /> : <ChatPage />,
);
