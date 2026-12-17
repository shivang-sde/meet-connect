// ─────────────────────────────────────────────────────────────
// src/App.jsx  —  Sellspark Connect (chat, calls, meetings)
// ─────────────────────────────────────────────────────────────
// Connect is the whole app: sign-in, /chatapp, meeting links, the meeting
// invitation reply page and alert calls. Any other path opens in Sellspark HRMS
// (ConnectElsewhere → HRMS_URL + path).
// ─────────────────────────────────────────────────────────────

import { lazy, Suspense } from "react";
import { Routes, Route } from "react-router-dom";
import Login from "./pages/Login";
import MeetingResponse from "./pages/MeetingResponse";
import ChatApp from "./chat/ChatApp";
import CrmAdminPage from "./admin/CrmAdminPage";
import ConnectElsewhere from "./chat/ConnectElsewhere";
import ProtectedRoute from "./components/ProtectedRoute";
import TabBadge from "./components/notifications/TabBadge";
import ChatBridge from "./chat/ChatBridge";
import CallLayer from "./chat/CallLayer";
import { ViewerHost } from "./components/files/FloatingViewer";
import { DesktopUpdateBanner } from "./components/DesktopUpdate";
import AppUpdate from "./components/AppUpdate";
import { useMeetSession } from "./meet/meetSession";
import { MeetPopoutPill, MeetWindowPage, deskMeetings, isMeetWindow, restoreMeetWindow } from "./meet/MeetPopout";

// the meeting room (LiveKit video) loads only when a meeting is opened
const MeetPage = lazy(() => import("./meet/MeetPage"));
const AlertCallPage = lazy(() => import("./chat/AlertCallPage"));   // an alert call (URL down / urgent broadcast)
const MeetingLayer = lazy(() => import("./meet/MeetPage").then((m) => ({ default: m.MeetingLayer })));

restoreMeetWindow();

export default function App() {
  return (
    <>
      {/* the desktop app's meeting window runs only the meeting */}
      {!isMeetWindow() && <ChatBridge />}
      {!isMeetWindow() && <TabBadge />}
      {!isMeetWindow() && <CallLayer />}
      {!isMeetWindow() && <ViewerHost />}
      {!isMeetWindow() && <AppUpdate />}
      {!isMeetWindow() && <DesktopUpdateBanner />}
      <MeetingHost />
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/meeting-response/:token" element={<MeetingResponse />} />
        <Route path="/meet-window" element={<MeetWindowPage />} />
        <Route path="/alert-call/:id" element={<Suspense fallback={<div className="min-h-screen bg-slate-50" />}><AlertCallPage /></Suspense>} />
        <Route path="/meet/:code" element={<Suspense fallback={<div className="min-h-screen bg-slate-950" />}><MeetPage /></Suspense>} />
        <Route element={<ProtectedRoute />}>
          <Route path="/chatapp" element={<ChatApp />} />
          <Route path="/admin/crm" element={<CrmAdminPage />} />
          <Route path="*" element={<ConnectElsewhere />} />
        </Route>
      </Routes>
    </>
  );
}

// loads the meeting room's code only once you are in a meeting
function MeetingHost() {
  const { active } = useMeetSession();
  if (!active) return null;
  if (deskMeetings()) return <MeetPopoutPill />;   // Sellspark for Windows: the meeting runs in its own window
  return <Suspense fallback={null}><MeetingLayer /></Suspense>;
}
