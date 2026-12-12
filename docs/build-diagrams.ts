// Generates the README diagrams as standalone SVG files (English and Japanese).
//   node docs/build-diagrams.ts
// The SVGs carry their own background, so they read the same on light and dark pages.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Lang = "en" | "ja";
type L = Record<Lang, string>;
const out = join(dirname(fileURLToPath(import.meta.url)), "img");
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Hiragino Sans', 'Noto Sans JP', 'Yu Gothic UI', sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const C = {
  bg: "#F8FAFC", card: "#FFFFFF", line: "#E2E8F0", ink: "#0F172A", sub: "#475569", muted: "#94A3B8",
  blue: "#2563EB", blueTint: "#EFF6FF", blueLine: "#BFDBFE",
  violet: "#7C3AED", violetTint: "#F5F3FF", violetLine: "#DDD6FE",
  green: "#059669", greenTint: "#ECFDF5", greenLine: "#A7F3D0",
  amber: "#B45309", amberTint: "#FFFBEB", amberLine: "#FDE68A",
  red: "#DC2626", redTint: "#FEF2F2", redLine: "#FECACA",
  slateTint: "#F1F5F9",
};
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

class Svg {
  parts: string[] = [];
  w: number; h: number;
  constructor(w: number, h: number) { this.w = w; this.h = h; }
  rect(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; r?: number; sw?: number; dash?: string; opacity?: number } = {}) {
    this.parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${o.r ?? 10}" fill="${o.fill ?? C.card}" stroke="${o.stroke ?? "none"}" stroke-width="${o.sw ?? 1.5}"${o.dash ? ` stroke-dasharray="${o.dash}"` : ""}${o.opacity !== undefined ? ` opacity="${o.opacity}"` : ""}/>`);
  }
  text(x: number, y: number, s: string, o: { size?: number; weight?: number; fill?: string; anchor?: "start" | "middle" | "end"; mono?: boolean; spacing?: number } = {}) {
    this.parts.push(`<text x="${x}" y="${y}" font-family="${o.mono ? MONO : FONT}" font-size="${o.size ?? 14}" font-weight="${o.weight ?? 400}" fill="${o.fill ?? C.ink}" text-anchor="${o.anchor ?? "start"}"${o.spacing ? ` letter-spacing="${o.spacing}"` : ""}>${esc(s)}</text>`);
  }
  lines(x: number, y: number, rows: string[], o: Parameters<Svg["text"]>[3] & { gap?: number } = {}) {
    rows.forEach((row, i) => this.text(x, y + i * (o.gap ?? 19), row, o));
  }
  // Polyline arrow through the given points, with an arrowhead at the end (and optionally at the start).
  arrow(points: [number, number][], o: { color?: string; dash?: string; both?: boolean; sw?: number } = {}) {
    const color = o.color ?? C.sub;
    const id = "a" + color.replace("#", "");
    const d = points.map(([x, y], i) => (i ? "L" : "M") + x + " " + y).join(" ");
    this.defs.add(`<marker id="${id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${color}"/></marker>`);
    this.parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${o.sw ?? 1.8}" stroke-linejoin="round"${o.dash ? ` stroke-dasharray="${o.dash}"` : ""} marker-end="url(#${id})"${o.both ? ` marker-start="url(#${id})"` : ""}/>`);
  }
  line(x1: number, y1: number, x2: number, y2: number, o: { color?: string; dash?: string; sw?: number } = {}) {
    this.parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${o.color ?? C.line}" stroke-width="${o.sw ?? 1.5}"${o.dash ? ` stroke-dasharray="${o.dash}"` : ""}/>`);
  }
  circle(x: number, y: number, r: number, fill: string, stroke = "none") {
    this.parts.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="2"/>`);
  }
  // Label on a small background so it stays readable where it crosses a line.
  tag(x: number, y: number, s: string, o: { fill?: string; bg?: string; size?: number; mono?: boolean; weight?: number; w?: number } = {}) {
    const size = o.size ?? 12;
    const w = o.w ?? Math.ceil([...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? size : size * (o.mono ? 0.62 : 0.56)), 0)) + 14;
    this.rect(x - w / 2, y - size - 3, w, size + 10, { fill: o.bg ?? C.bg, r: 6 });
    this.text(x, y, s, { size, fill: o.fill ?? C.sub, anchor: "middle", mono: o.mono, weight: o.weight ?? 500 });
  }
  defs = new Set<string>();
  render(title: string) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${this.w} ${this.h}" width="${this.w}" height="${this.h}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<defs>${[...this.defs].join("")}<filter id="shadow" x="-5%" y="-5%" width="110%" height="120%"><feDropShadow dx="0" dy="2" stdDeviation="4" flood-color="#0F172A" flood-opacity="0.07"/></filter></defs>
<rect width="${this.w}" height="${this.h}" rx="16" fill="${C.bg}"/>
${this.parts.join("\n")}
</svg>
`;
  }
  shadowCard(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; r?: number } = {}) {
    this.parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${o.r ?? 14}" fill="${o.fill ?? C.card}" stroke="${o.stroke ?? C.line}" stroke-width="1.5" filter="url(#shadow)"/>`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Architecture
function architecture(lang: Lang) {
  const t = (l: L) => l[lang];
  const s = new Svg(980, 660);
  s.text(40, 46, t({ en: "Who does what", ja: "誰が何を担うか" }), { size: 22, weight: 700 });
  s.text(40, 70, t({ en: "Paseo runs the agents. The Orchestrator keeps them running. Your project owns the thinking.",
    ja: "Paseo がエージェントを動かし、Orchestrator が動かし続け、考える中身はプロジェクトが持つ。" }), { size: 13.5, fill: C.sub });

  // Human
  s.shadowCard(40, 96, 900, 62, { fill: C.card });
  s.circle(74, 127, 15, C.slateTint, C.muted);
  s.circle(74, 122, 5, C.muted);
  s.parts.push(`<path d="M64 136 q10 -11 20 0" fill="none" stroke="${C.muted}" stroke-width="2.4" stroke-linecap="round"/>`);
  s.text(102, 122, t({ en: "You", ja: "人間（オーナー）" }), { size: 15, weight: 700 });
  s.text(102, 142, t({ en: "talk to the main agent, steer with the CLI — nothing else is required",
    ja: "メインエージェントに話しかけ、CLI で止める・動かす。それ以外は不要" }), { size: 12.5, fill: C.sub });

  // Paseo daemon
  s.shadowCard(40, 204, 520, 300, { stroke: C.blueLine });
  s.rect(40, 204, 520, 44, { fill: C.blueTint, r: 14 });
  s.rect(40, 232, 520, 16, { fill: C.blueTint, r: 0 });
  s.text(60, 232, "Paseo daemon", { size: 16, weight: 700, fill: C.blue });
  s.text(540, 232, t({ en: "runs the LLM sessions", ja: "LLM セッションを実行" }), { size: 12.5, fill: C.blue, anchor: "end" });
  // main agent
  s.rect(64, 268, 472, 74, { fill: C.card, stroke: C.blue, sw: 2, r: 12 });
  s.text(84, 297, t({ en: "Main agent", ja: "メインエージェント" }), { size: 15, weight: 700 });
  s.text(84, 318, t({ en: "long-lived session · decides direction · delegates work",
    ja: "長期セッション ・ 方針決定 ・ 作業の委譲" }), { size: 12.5, fill: C.sub });
  s.rect(438, 280, 82, 24, { fill: C.blueTint, r: 12 });
  s.text(479, 297, t({ en: "entrypoint", ja: "entrypoint" }), { size: 11.5, fill: C.blue, anchor: "middle", weight: 600 });
  // sub agents
  const subs: L[] = [{ en: "sub-agent", ja: "サブエージェント" }, { en: "sub-agent", ja: "サブエージェント" }, { en: "sub-agent", ja: "サブエージェント" }];
  const roles = ["researcher", "worker", "reviewer"];
  subs.forEach((label, i) => {
    const x = 64 + i * 160;
    s.rect(x, 372, 152, 58, { fill: C.card, stroke: C.blueLine, r: 10 });
    s.text(x + 76, 396, t(label), { size: 13, weight: 600, anchor: "middle" });
    s.text(x + 76, 415, roles[i], { size: 11.5, fill: C.muted, anchor: "middle", mono: true });
    s.arrow([[x + 76, 342], [x + 76, 370]], { color: C.blueLine });
  });
  s.text(300, 452, t({ en: "separate sessions · one task each · role names are yours to define",
    ja: "独立セッション ・ 1 タスクずつ ・ 役割名は自由に定義" }), { size: 12, fill: C.sub, anchor: "middle" });
  s.line(64, 466, 536, 466, { color: C.blueLine });
  s.text(300, 488, t({ en: "sessions · heartbeats · schedules · permissions · usage reports",
    ja: "セッション ・ Heartbeat ・ Scheduler ・ 承認 ・ 利用枠レポート" }), { size: 12, fill: C.blue, anchor: "middle" });

  // Orchestrator
  s.shadowCard(620, 204, 320, 300, { stroke: C.violetLine });
  s.rect(620, 204, 320, 44, { fill: C.violetTint, r: 14 });
  s.rect(620, 232, 320, 16, { fill: C.violetTint, r: 0 });
  s.text(640, 232, "Orchestrator", { size: 16, weight: 700, fill: C.violet });
  s.text(920, 232, t({ en: "always on · no LLM", ja: "常駐 ・ LLM なし" }), { size: 12.5, fill: C.violet, anchor: "end" });
  const duties: L[] = [
    { en: "Apply model, effort and mode — and verify", ja: "モデル・推論強度・モードの適用と照合" },
    { en: "Track quota, fall back, wait, resume", ja: "利用枠の監視、切替、待機、自動再開" },
    { en: "Recover crashed or lost sessions", ja: "異常終了・取りこぼしからの復旧" },
    { en: "Answer permission requests by policy", ja: "承認要求をポリシーで処理" },
    { en: "Launch delegated jobs, report back", ja: "委譲ジョブの起動と完了通知" },
    { en: "Notify a person only when stuck", ja: "行き詰まったときだけ人に通知" },
  ];
  duties.forEach((d, i) => {
    const y = 270 + i * 33;
    s.circle(646, y + 6, 4.5, C.violet);
    s.text(662, y + 11, t(d), { size: 12.5 });
  });
  s.rect(640, 464, 280, 26, { fill: C.violetTint, r: 8 });
  s.text(780, 482, t({ en: "state in SQLite · reconciles every 30 s", ja: "状態は SQLite ・ 30 秒ごとに照合" }), { size: 11.5, fill: C.violet, anchor: "middle", weight: 600 });

  // Human arrows
  s.arrow([[300, 158], [300, 202]], { color: C.sub });
  s.tag(300, 185, t({ en: "instructions, questions", ja: "指示・質問" }), {});
  s.arrow([[780, 158], [780, 202]], { color: C.sub });
  s.tag(780, 185, "start · pause · resume · stop · status", { mono: true, size: 11 });

  // Between
  s.arrow([[620, 290], [562, 290]], { color: C.violet });
  s.tag(590, 276, "paseo CLI", { fill: C.violet, mono: true, size: 11 });
  s.arrow([[560, 322], [618, 322]], { color: C.blue });
  s.tag(590, 344, "delegate", { fill: C.blue, mono: true, size: 11 });

  // Project
  s.shadowCard(40, 548, 900, 78, { stroke: C.greenLine });
  s.text(60, 580, t({ en: "Your project repository", ja: "プロジェクトのリポジトリ" }), { size: 15, weight: 700, fill: C.green });
  s.text(60, 603, t({ en: "domain knowledge lives here — the Orchestrator has none", ja: "ドメイン知識はここに置く。Orchestrator は持たない" }), { size: 12.5, fill: C.sub });
  const files = ["orchestrator/config.yaml", "prompts/*.md", lang === "en" ? "checkpoint · wiki" : "チェックポイント · Wiki"];
  const chipW = (f: string) => Math.ceil([...f].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 12.5 : 7.4), 0)) + 22;
  let fx = 920 - files.reduce((n, f) => n + chipW(f) + 10, -10);
  for (const f of files) {
    const w = chipW(f);
    s.rect(fx, 573, w, 28, { fill: C.greenTint, stroke: C.greenLine, r: 8 });
    s.text(fx + w / 2, 592, f, { size: 12, mono: !/[^\x00-\xff]/.test(f.replace("·", "")), fill: C.green, anchor: "middle" });
    fx += w + 10;
  }
  s.arrow([[300, 504], [300, 546]], { color: C.green, both: true });
  s.tag(300, 530, t({ en: "read · write", ja: "読み書き" }), { fill: C.green });
  s.arrow([[780, 546], [780, 506]], { color: C.green });
  s.tag(780, 530, t({ en: "reads config and prompts", ja: "設定とプロンプトを読む" }), { fill: C.green });
  return s.render(t({ en: "Architecture: you, the Paseo daemon, the Orchestrator and your project repository",
    ja: "アーキテクチャ：人間、Paseo daemon、Orchestrator、プロジェクトのリポジトリ" }));
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. Reconcile tick
function reconcile(lang: Lang) {
  const t = (l: L) => l[lang];
  const s = new Svg(980, 528);
  s.text(40, 46, t({ en: "One reconcile tick, for every job", ja: "照合 1 回の流れ（ジョブごと）" }), { size: 22, weight: 700 });
  s.text(40, 70, t({ en: "Every 30 seconds the Orchestrator compares what should be running with what Paseo reports, and acts only on the difference.",
    ja: "30 秒ごとに「あるべき状態」と Paseo の実際の状態を比べ、差があるときだけ動く。" }), { size: 13.5, fill: C.sub });

  type Outcome = { kind: "ok" | "wait" | "fix" | "stop"; label: L };
  const steps: { title: L; ask: L; outcomes: Outcome[] }[] = [
    { title: { en: "Observe", ja: "観測" }, ask: { en: "Where is this job's session?", ja: "このジョブのセッションは？" },
      outcomes: [
        { kind: "ok", label: { en: "found by its label", ja: "ラベルで特定" } },
        { kind: "fix", label: { en: "adopt a launch whose reply was lost", ja: "応答を失った起動を回収" } },
        { kind: "wait", label: { en: "no proof yet → do not relaunch", ja: "証拠なし → 再起動せず" } },
      ] },
    { title: { en: "Guard", ja: "制御" }, ask: { en: "May it run right now?", ja: "今、動いてよいか？" },
      outcomes: [
        { kind: "stop", label: { en: "paused → let the turn finish", ja: "pause → 終了を待つ" } },
        { kind: "stop", label: { en: "stopped → interrupt", ja: "stop → 中断" } },
        { kind: "fix", label: { en: "permission asked → deny or wait", ja: "承認要求 → 拒否/待機" } },
      ] },
    { title: { en: "Judge", ja: "判定" }, ask: { en: "How did the last turn end?", ja: "前のターンの結果は？" },
      outcomes: [
        { kind: "wait", label: { en: "still running → leave it alone", ja: "実行中 → 何も送らない" } },
        { kind: "fix", label: { en: "limit error → try the next model", ja: "上限エラー → 次の候補へ" } },
        { kind: "fix", label: { en: "crashed → retry with backoff", ja: "異常終了 → 待って再試行" } },
        { kind: "ok", label: { en: "finished → idle grace / done", ja: "完了 → 待機/終了" } },
      ] },
    { title: { en: "Choose", ja: "選択" }, ask: { en: "Which model can take the next turn?", ja: "次に使えるモデルは？" },
      outcomes: [
        { kind: "ok", label: { en: "first candidate with quota", ja: "枠のある最上位の候補" } },
        { kind: "wait", label: { en: "quota full → skip it", ja: "枠が満杯 → 飛ばす" } },
        { kind: "wait", label: { en: "none left → wait for a reset", ja: "候補なし → 回復を待つ" } },
      ] },
    { title: { en: "Act", ja: "実行" }, ask: { en: "Same session, or a new one?", ja: "同じセッションか、新規か？" },
      outcomes: [
        { kind: "ok", label: { en: "settings match → send “continue”", ja: "一致 →「続行」を送る" } },
        { kind: "fix", label: { en: "drifted or switched → new session", ja: "不一致・切替 → 新規" } },
        { kind: "ok", label: { en: "hand off: prompt, checkpoint, task", ja: "引き継ぎ：指示・チェックポイント・タスク" } },
      ] },
  ];
  const style = {
    ok: { fill: C.greenTint, stroke: C.greenLine, ink: C.green },
    wait: { fill: C.slateTint, stroke: C.line, ink: C.sub },
    fix: { fill: C.amberTint, stroke: C.amberLine, ink: C.amber },
    stop: { fill: C.redTint, stroke: C.redLine, ink: C.red },
  } as const;
  const cw = 168, gap = 15, x0 = 40, y0 = 104, ch = 316;
  steps.forEach((st, i) => {
    const x = x0 + i * (cw + gap);
    s.shadowCard(x, y0, cw, ch, { stroke: C.violetLine });
    s.circle(x + 26, y0 + 30, 14, C.violet);
    s.text(x + 26, y0 + 35.5, String(i + 1), { size: 14, weight: 700, fill: "#FFFFFF", anchor: "middle" });
    s.text(x + 48, y0 + 36, t(st.title), { size: 16.5, weight: 700 });
    const ask = t(st.ask);
    const askRows = wrap(ask, lang === "ja" ? 13 : 23);
    s.lines(x + 14, y0 + 66, askRows, { size: 12.5, fill: C.sub, gap: 17 });
    let y = y0 + 66 + askRows.length * 17 + 10;
    for (const o of st.outcomes) {
      const rows = wrap(t(o.label), lang === "ja" ? 12 : 21);
      const h = 14 + rows.length * 16;
      const k = style[o.kind];
      s.rect(x + 10, y, cw - 20, h, { fill: k.fill, stroke: k.stroke, r: 8 });
      s.lines(x + 20, y + 19, rows, { size: 11.8, fill: k.ink, gap: 16, weight: 500 });
      y += h + 8;
    }
    if (i < steps.length - 1) s.arrow([[x + cw + 2, y0 + 30], [x + cw + gap - 2, y0 + 30]], { color: C.violet, sw: 2 });
  });
  // Legend
  const ly = 448;
  const legend: [keyof typeof style, L][] = [
    ["ok", { en: "normal path", ja: "通常の流れ" }], ["fix", { en: "recovery", ja: "復旧" }],
    ["wait", { en: "wait — nothing is sent", ja: "待機（何も送らない）" }], ["stop", { en: "operator control", ja: "操作による制御" }],
  ];
  let lx = 40;
  for (const [kind, label] of legend) {
    const k = style[kind];
    s.rect(lx, ly, 18, 18, { fill: k.fill, stroke: k.stroke, r: 5 });
    s.text(lx + 26, ly + 14, t(label), { size: 12.5, fill: C.sub });
    lx += 46 + [...t(label)].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 12.5 : 6.6), 0);
  }
  s.text(40, ly + 50, t({ en: "A healthy running turn is never interrupted or re-prompted.",
    ja: "正常に実行中のターンには、割り込みも追加指示もしない。" }), { size: 13, fill: C.violet, weight: 600 });
  return s.render(t({ en: "The five steps of one reconcile tick", ja: "照合 1 回の 5 ステップ" }));
}
function wrap(text: string, max: number): string[] {
  if (/[　-鿿]/.test(text)) {
    const rows: string[] = [];
    let row = "";
    let width = 0;
    for (const ch of text) {
      const w = ch.charCodeAt(0) > 255 ? 1 : 0.55;
      if (width + w > max && row) { rows.push(row); row = ""; width = 0; }
      row += ch; width += w;
    }
    if (row) rows.push(row);
    return rows;
  }
  const rows: string[] = [];
  let row = "";
  for (const word of text.split(" ")) {
    if ((row + " " + word).trim().length > max && row) { rows.push(row); row = word; }
    else row = (row + " " + word).trim();
  }
  if (row) rows.push(row);
  return rows;
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. Fallback timeline
function fallback(lang: Lang) {
  const t = (l: L) => l[lang];
  const s = new Svg(980, 534);
  s.text(40, 46, t({ en: "Usage limits: fall back, wait, resume, return", ja: "利用上限：切替、待機、再開、復帰" }), { size: 22, weight: 700 });
  s.text(40, 70, t({ en: "One job over a day. Candidates are tried top to bottom; the job always returns to the best one that has quota.",
    ja: "1 つのジョブの 1 日の例。候補は上から順に試し、枠が戻れば上位の候補へ戻る。" }), { size: 13.5, fill: C.sub });

  const x0 = 200, x1 = 940, rowH = 62, y0 = 124;
  const rows: { name: string; note: L; color: string; tint: string; line: string }[] = [
    { name: "claude/opus", note: { en: "1st choice", ja: "第 1 候補" }, color: C.violet, tint: C.violetTint, line: C.violetLine },
    { name: "antigravity/gemini", note: { en: "2nd choice", ja: "第 2 候補" }, color: C.blue, tint: C.blueTint, line: C.blueLine },
    { name: "codex/gpt", note: { en: "3rd choice", ja: "第 3 候補" }, color: C.green, tint: C.greenTint, line: C.greenLine },
  ];
  const X = (h: number) => x0 + (x1 - x0) * h / 12;
  // grid
  for (let h = 0; h <= 12; h += 2) {
    s.line(X(h), y0 - 8, X(h), y0 + rowH * 3 + 4, { color: C.line, dash: "3 5" });
    s.text(X(h), y0 + rowH * 3 + 24, (9 + h) % 24 + ":00", { size: 11.5, fill: C.muted, anchor: "middle", mono: true });
  }
  rows.forEach((r, i) => {
    const y = y0 + i * rowH;
    s.text(40, y + 24, r.name, { size: 13, weight: 600, mono: true });
    s.text(40, y + 42, t(r.note), { size: 11.5, fill: C.muted });
    s.rect(x0, y + 8, x1 - x0, 34, { fill: C.slateTint, r: 8 });
  });
  const bar = (row: number, from: number, to: number) => {
    const r = rows[row];
    s.rect(X(from), y0 + row * rowH + 8, X(to) - X(from), 34, { fill: r.color, r: 8 });
  };
  const cool = (row: number, from: number, to: number) => {
    const r = rows[row];
    const id = "hatch" + row;
    s.defs.add(`<pattern id="${id}" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" fill="${r.tint}"/><rect width="3" height="8" fill="${r.line}"/></pattern>`);
    s.parts.push(`<rect x="${X(from)}" y="${y0 + row * rowH + 8}" width="${X(to) - X(from)}" height="34" rx="8" fill="url(#${id})" stroke="${r.line}" stroke-width="1.2"/>`);
  };
  // Story: opus 0-1.5 (limit) cooldown to 5; gemini 1.5-3 (limit) cooldown to 6.5; codex 3-4 (limit) cooldown to 8;
  // wait 4-5; opus resumes 5-6.2 (limit) cooldown to 10; gemini 6.5... actually 6.2: gemini cooling until 6.5 → codex cooling → wait 6.2-6.5;
  bar(0, 0, 1.5); cool(0, 1.5, 5);
  bar(1, 1.5, 3); cool(1, 3, 6.5);
  bar(2, 3, 4); cool(2, 4, 8);
  bar(0, 5, 6.3); cool(0, 6.3, 10);
  bar(1, 6.5, 8.2); cool(1, 8.2, 11.5);
  bar(2, 8.2, 10.5);
  bar(0, 10.5, 12);
  // handoff arrows
  const hop = (fromRow: number, toRow: number, at: number) => {
    const ya = y0 + fromRow * rowH + (toRow > fromRow ? 42 : 8);
    const yb = y0 + toRow * rowH + (toRow > fromRow ? 8 : 42);
    s.arrow([[X(at), ya], [X(at), yb]], { color: C.ink, sw: 1.6 });
  };
  hop(0, 1, 1.5); hop(1, 2, 3); hop(1, 2, 8.2); hop(2, 0, 10.5);
  // limit markers
  const hit = (row: number, at: number) => {
    const y = y0 + row * rowH + 8;
    s.parts.push(`<path d="M${X(at) - 7} ${y - 3} L${X(at) + 7} ${y - 3} L${X(at)} ${y + 9} z" fill="${C.red}"/>`);
  };
  hit(0, 1.5); hit(1, 3); hit(2, 4); hit(0, 6.3); hit(1, 8.2);
  // waiting bands
  const wait = (from: number, to: number) => {
    s.rect(X(from), y0 - 8, X(to) - X(from), rowH * 3 + 12, { fill: "#0F172A", opacity: 0.06, r: 6 });
  };
  wait(4, 5); wait(6.3, 6.5);

  // callouts
  const cy = y0 + rowH * 3 + 56;
  const notes: { n: string; at: number; title: L; body: L }[] = [
    { n: "1", at: 1.5, title: { en: "Limit hit mid-turn", ja: "ターン中に上限" },
      body: { en: "The error is recognised. The model is skipped while its usage window is full, else retried after retrySeconds.",
        ja: "エラー文面を検知。枠が満杯の間はそのモデルを飛ばし、空きがあれば retrySeconds 後に再試行。" } },
    { n: "2", at: 3, title: { en: "Fall back with a handoff", ja: "引き継いで切替" },
      body: { en: "A new session on the next candidate gets the role prompt, the checkpoint path and the task.",
        ja: "次の候補で新セッションを立て、役割の指示・チェックポイント・タスクを渡す。" } },
    { n: "3", at: 4.5, title: { en: "Everything exhausted", ja: "全候補が枯渇" },
      body: { en: "The job waits. Nothing is sent. Usage is re-read every tick until a window resets.",
        ja: "ジョブは待機し、何も送らない。枠が戻るまで毎回利用枠を読み直す。" } },
    { n: "4", at: 10.5, title: { en: "Return to the best", ja: "上位の候補へ復帰" },
      body: { en: "When a better candidate has quota again, the job moves back at a turn boundary (after switchBackSeconds).",
        ja: "上位の候補の枠が戻れば、ターンの境目で戻る（switchBackSeconds 経過後）。" } },
  ];
  const nw = 216;
  notes.forEach((n, i) => {
    const x = 40 + i * (nw + 12);
    s.shadowCard(x, cy, nw, 124, {});
    s.circle(x + 22, cy + 24, 11, C.ink);
    s.text(x + 22, cy + 28.5, n.n, { size: 12.5, weight: 700, fill: "#FFFFFF", anchor: "middle" });
    s.text(x + 40, cy + 29, t(n.title), { size: 13.5, weight: 700 });
    s.lines(x + 14, cy + 52, wrap(t(n.body), lang === "ja" ? 16 : 32), { size: 11.6, fill: C.sub, gap: 16 });
    // number badge on the timeline
    s.circle(X(n.at), y0 - 20, 10, C.ink);
    s.text(X(n.at), y0 - 15.8, n.n, { size: 11.5, weight: 700, fill: "#FFFFFF", anchor: "middle" });
  });
  // legend, top right
  const ly = 34;
  s.rect(770, ly, 22, 14, { fill: C.violet, r: 4 });
  s.text(798, ly + 12, t({ en: "running", ja: "稼働" }), { size: 11.5, fill: C.sub });
  s.defs.add(`<pattern id="hatchL" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" fill="${C.slateTint}"/><rect width="3" height="8" fill="${C.muted}"/></pattern>`);
  s.parts.push(`<rect x="852" y="${ly}" width="22" height="14" rx="4" fill="url(#hatchL)"/>`);
  s.text(880, ly + 12, t({ en: "no quota", ja: "枠なし" }), { size: 11.5, fill: C.sub });
  s.parts.push(`<path d="M${770 - 7 + 7} ${ly + 24} L${770 + 14} ${ly + 24} L${770 + 7} ${ly + 35} z" fill="${C.red}"/>`);
  s.text(798, ly + 34, t({ en: "limit hit", ja: "上限に到達" }), { size: 11.5, fill: C.sub });
  return s.render(t({ en: "Timeline of one job falling back across three model candidates and returning",
    ja: "1 つのジョブが 3 つの候補を切り替え、上位へ戻るまでのタイムライン" }));
}

mkdirSync(out, { recursive: true });
for (const lang of ["en", "ja"] as const) {
  writeFileSync(join(out, `architecture.${lang}.svg`), architecture(lang));
  writeFileSync(join(out, `reconcile.${lang}.svg`), reconcile(lang));
  writeFileSync(join(out, `fallback.${lang}.svg`), fallback(lang));
}
console.log("diagrams written to " + out);
