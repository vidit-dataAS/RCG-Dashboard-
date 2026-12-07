"use client";

import { useEffect, useRef } from 'react';

/** Background refresh cadence for dashboards (ms). */
export const AUTO_REFRESH_MS = 8000;

/**
 * Periodically calls `refresh` in the background so dashboards pick up new data
 * — e.g. an Excel edit imported by the folder watcher — without a manual page
 * reload. Also refreshes when the browser tab regains focus, and pauses while
 * the tab is hidden (no wasted polling in background tabs).
 *
 * Pass a SILENT refresh (one that does not toggle a loading state or surface
 * transient errors) so these background updates never make the UI flicker.
 */
export function useAutoRefresh(refresh: () => void, ms: number = AUTO_REFRESH_MS): void {
  const saved = useRef(refresh);
  saved.current = refresh;

  useEffect(() => {
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      saved.current();
    };
    const id = window.setInterval(tick, ms);
    window.addEventListener('focus', tick);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', tick);
    };
  }, [ms]);
}
