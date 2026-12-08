import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { clearAuth, isAuthenticated } from "../lib/auth";

const IDLE_MS = Number(import.meta.env.VITE_SESSION_IDLE_MS) || 30 * 60 * 1000;
const WARN_MS = Math.max(60 * 1000, IDLE_MS - 5 * 60 * 1000);
const ACTIVITY_EVENTS = [
  "mousemove",
  "keydown",
  "click",
  "scroll",
  "touchstart",
  "focus",
];

export function SessionIdleWatcher() {
  const [warning, setWarning] = useState(false);
  const warnTimer = useRef(null);
  const logoutTimer = useRef(null);
  const lastReset = useRef(0);

  const logout = useCallback(async () => {
    clearTimeout(warnTimer.current);
    clearTimeout(logoutTimer.current);
    setWarning(false);
    await clearAuth();
    window.location.assign("/login");
  }, []);

  const reset = useCallback(() => {
    clearTimeout(warnTimer.current);
    clearTimeout(logoutTimer.current);
    setWarning(false);
    warnTimer.current = setTimeout(() => setWarning(true), WARN_MS);
    logoutTimer.current = setTimeout(logout, IDLE_MS);
  }, [logout]);

  useEffect(() => {
    if (!isAuthenticated()) {
      return undefined;
    }
    reset();
    const onActivity = () => {
      // Avoid resetting timers on every mousemove pixel.
      if (Date.now() - lastReset.current < 5000) {
        return;
      }
      lastReset.current = Date.now();
      reset();
    };
    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, onActivity, { passive: true });
    }
    const interceptor = axios.interceptors.response.use(
      (response) => response,
      (error) => {
        if (error.response?.data?.code === "SESSION_IDLE_TIMEOUT") {
          logout();
        }
        return Promise.reject(error);
      },
    );
    return () => {
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, onActivity);
      }
      axios.interceptors.response.eject(interceptor);
      clearTimeout(warnTimer.current);
      clearTimeout(logoutTimer.current);
    };
  }, [reset, logout]);

  if (!warning) {
    return null;
  }

  const minutes = Math.round(IDLE_MS / 60000);
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-md rounded-2xl border border-zinc-700 bg-zinc-900 p-6 text-center shadow-2xl">
        <h2 className="text-lg font-semibold text-white">Still there?</h2>
        <p className="mt-2 text-sm text-zinc-400">
          You'll be signed out in about 5 minutes after {minutes} minutes of
          inactivity. Stay signed in to keep working.
        </p>
        <div className="mt-5 flex justify-center gap-3">
          <button
            type="button"
            onClick={reset}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500"
          >
            Stay signed in
          </button>
          <button
            type="button"
            onClick={logout}
            className="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800"
          >
            Log out now
          </button>
        </div>
      </div>
    </div>
  );
}
