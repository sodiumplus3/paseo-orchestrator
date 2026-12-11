import type { Usage } from "./paseo.ts";

// A report is refreshed when it is missing, ambiguous, stale, or a window reset has passed since it was sampled.
export function needsRefresh(reports: Usage[], sources: string[], now: number, maxAge: number) {
  return sources.some(source => {
    const matches = reports.filter(report => report.source === source);
    const report = matches[0];
    return matches.length !== 1 || !report.available || !Number.isFinite(report.sampledAt) ||
      report.sampledAt <= now - maxAge || report.sampledAt > now ||
      report.windows.some(w => report.sampledAt < w.reset && w.reset <= now);
  });
}
