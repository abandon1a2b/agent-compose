import { createRoot } from "react-dom/client";
import { ChatPage } from "./chat";
import { HarnessPage } from "./harness";
import { ProfileDetailPage, ProfileListPage } from "./profiles";
import { SettingsPage } from "./settings";
import "./app.css";

const pathname = location.pathname.replace(/\/$/, "");
const profile = /^\/profiles\/([a-zA-Z0-9-]+)$/.exec(pathname);
const profileEntry = new URLSearchParams(location.search).get("profile") ?? undefined;
createRoot(document.getElementById("root")!).render(
  pathname === "/settings" ? <SettingsPage /> :
    pathname === "/harness" ? <HarnessPage /> :
      pathname === "/profiles" ? <ProfileListPage /> :
        profile ? <ProfileDetailPage id={profile[1]} /> : <ChatPage profileEntry={profileEntry} />,
);
