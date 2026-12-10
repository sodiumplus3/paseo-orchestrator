import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ObservedProject } from "./config.ts";
import type { Usage } from "./paseo.ts";
import type { Desired } from "./reconcile.ts";

const required = ["five_hour", "weekly"];
const counter = (used: number) => Number.isFinite(used) && used >= 0 && used <= 100;

export function needsRefresh(reports: Usage[], sources: string[], now: number, maxAge: number) {
  return sources.some(source => {
    const matches = reports.filter(report => report.source === source);
    const report = matches[0];
    return matches.length !== 1 || !report.available || !Number.isFinite(report.sampledAt) ||
      report.sampledAt <= now - maxAge || report.sampledAt > now ||
      required.some(id => !report.windows.some(w => w.id === id && counter(w.used))) ||
      report.windows.some(w => report.sampledAt < w.reset && w.reset <= now);
  });
}

export function publishAdmission(project: ObservedProject, desired: Desired, reports: Usage[], now: number, maxAge: number,
  history: Usage[][] = []) {
  if (!project.admission) return false;
  const { file, usedPct } = project.admission;
  const sources = project.quotaSources.map(source => {
    const matches = reports.filter(report => report.source === source);
    const report = matches[0];
    if (matches.length !== 1 || !report.available || !Number.isFinite(report.sampledAt) ||
        report.sampledAt <= now - maxAge || report.sampledAt > now ||
        required.some(id => report.windows.filter(w => w.id === id && counter(w.used)).length !== 1)) {
      return { source, available: false };
    }
    const windows = report.windows.filter(w => counter(w.used)).map(w => {
      const old = w.id === "five_hour" && Number.isFinite(w.reset) && history.flat()
        .find(r => r.source === source && r.available && report.sampledAt - r.sampledAt >= 300_000 &&
          r.windows.some(v => v.id === w.id && v.reset === w.reset && counter(v.used)));
      const oldUsed = old ? old.windows.find(v => v.id === w.id && v.reset === w.reset)!.used : w.used;
      const projection = old ? Math.max(0, w.used - oldUsed) * 600_000 / (report.sampledAt - old.sampledAt) : 0;
      return {
        id: w.id, used: w.used, reset: Number.isFinite(w.reset) ? w.reset : null,
        blocked: w.used >= usedPct || (report.sampledAt < w.reset && w.reset <= now) ||
          (projection > 0 && w.used + projection >= Math.min(100, usedPct + 1)),
      };
    });
    return { source, available: true, sampledAt: report.sampledAt, validUntil: report.sampledAt + maxAge, windows };
  });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, desired, observedAt: now, sources }) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
  return desired === "running" && sources.some(source => source.available &&
    source.windows?.filter(w => required.includes(w.id)).every(w => !w.blocked));
}
