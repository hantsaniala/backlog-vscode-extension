/**
 * Live dashboard HTML, built from the parsed backlog (mirrors the `backlog`
 * CLI's dashboard: totals, status/priority/type bars, sprint and epic progress).
 * No vscode import, so it is testable with bun.
 */

import {
  Backlog,
  PRIORITY_LABELS,
  PRIORITY_ORDER,
  Sprint,
  STATUS_LABELS,
  STATUS_ORDER,
  Task,
  TYPE_LABELS,
  TaskType,
} from "./types";
import { marked } from "marked";

import { epicProgress } from "./grouping";
import { statusCounts } from "./parser";

export function escapeHtml(value: unknown): string {
  // Coerced: frontmatter can hold numbers, nulls or other non-string values.
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * GitHub-flavored markdown to HTML: task lists, tables, strikethrough, autolinks.
 * Raw HTML passes through; the webview CSP blocks scripts and inline handlers.
 */
export function renderMarkdown(text: string): string {
  return marked.parse(text, { gfm: true, async: false });
}

/**
 * Turn known item ids found in rendered HTML text into clickable buttons.
 * Tags, link text and code blocks are left alone; `self` is never linked.
 */
export function linkIds(html: string, ids: Set<string>, self = ""): string {
  const targets = [...ids].filter((id) => id && id !== self).sort((a, b) => b.length - a.length);
  if (targets.length === 0) return html;
  const escaped = targets.map((id) => escapeHtml(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\w-])(${escaped.join("|")})(?![\\w-])`, "g");
  let skip = 0;
  return html
    .split(/(<[^>]+>)/)
    .map((part) => {
      if (part.startsWith("<")) {
        if (/^<(a|pre)[\s>]/i.test(part)) skip++;
        else if (/^<\/(a|pre)>/i.test(part)) skip = Math.max(0, skip - 1);
        return part;
      }
      return skip ? part : part.replace(pattern, (id) => `<button class="rel" data-id="${id}">${id}</button>`);
    })
    .join("");
}

export function sprintPoints(tasks: Task[], sprint: Sprint): { total: number; completed: number } {
  let total = 0;
  let completed = 0;
  for (const task of tasks) {
    if (task.sprint !== sprint.id && task.sprint !== sprint.name) continue;
    const points = task.story_points ?? 0;
    total += points;
    if (task.status === "done") completed += points;
  }
  return { total, completed };
}

export const STATUS_COLORS: Record<string, string> = {
  todo: "#3794ff",
  "in-progress": "#cca700",
  review: "#b180d7",
  "on-hold": "#8b949e",
  done: "#3fb950",
  cancelled: "#f14c4c",
};
const PRIORITY_COLORS: Record<string, string> = {
  critical: "#f14c4c",
  high: "#e8833a",
  medium: "#3794ff",
  low: "#8b949e",
};
export const TYPE_COLORS: Partial<Record<TaskType, string>> = {
  bug: "#f14c4c",
  story: "#b180d7",
  task: "#3794ff",
  spike: "#cca700",
  chore: "#8b949e",
};
const TYPE_ORDER: TaskType[] = ["bug", "story", "task", "spike", "chore"];

interface Bar {
  label: string;
  count: number;
  color: string;
}

function bars(title: string, rows: Bar[], total: number): string {
  const max = Math.max(1, ...rows.map((r) => r.count));
  const body = rows
    .map((r) => {
      const pct = total ? Math.round((r.count / total) * 100) : 0;
      return `<div class="bar-row"><span class="bar-label">${escapeHtml(r.label)}</span><span class="bar-track"><span class="bar-fill" style="width:${(r.count / max) * 100}%;background:${r.color}"></span></span><span class="bar-num">${r.count} <span class="muted">${pct}%</span></span></div>`;
    })
    .join("");
  return `<section class="card"><h2>${title}</h2>${body}</section>`;
}

function progress(done: number, total: number): string {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return `<span class="bar-track"><span class="bar-fill" style="width:${pct}%;background:${STATUS_COLORS.done}"></span></span><span class="bar-num">${done}/${total} <span class="muted">${pct}%</span></span>`;
}

export function renderDashboardHtml(
  backlog: Backlog,
  opts: { nonce: string; cspSource: string; hasMarkdown: boolean }
): string {
  const tasks = backlog.allTasks;
  const total = tasks.length;
  const counts = statusCounts(tasks);
  const countBy = (pred: (t: Task) => boolean) => tasks.filter(pred).length;

  const stats = [
    ["Tasks", total],
    ["Done", counts.done],
    ["WIP", counts["in-progress"]],
    ["Sprints", backlog.current.sprints.length],
    ["Epics", backlog.allEpics.size],
  ]
    .map(([label, n]) => `<div class="stat"><span class="stat-num">${n}</span><span class="muted">${label}</span></div>`)
    .join("");

  const statusBars = bars(
    "Status",
    STATUS_ORDER.filter((s) => counts[s] > 0 || s === "todo").map((s) => ({
      label: STATUS_LABELS[s],
      count: counts[s],
      color: STATUS_COLORS[s],
    })),
    total
  );
  const priorityBars = bars(
    "Priority",
    PRIORITY_ORDER.map((p) => ({ label: PRIORITY_LABELS[p], count: countBy((t) => t.priority === p), color: PRIORITY_COLORS[p] })),
    total
  );
  const typeBars = bars(
    "Type",
    TYPE_ORDER.map((tp) => ({ label: TYPE_LABELS[tp], count: countBy((t) => t.type === tp), color: TYPE_COLORS[tp]! })),
    total
  );

  const sprintRows = backlog.current.sprints
    .map((sp) => {
      const { total: pts, completed } = sprintPoints(tasks, sp);
      const goal = sp.goal ? ` <span class="muted">— ${escapeHtml(sp.goal)}</span>` : "";
      return `<button class="row" data-id="${escapeHtml(sp.id)}"><span class="row-title">${escapeHtml(sp.name)}${goal}</span>${progress(completed, pts)}</button>`;
    })
    .join("");
  const epicRows = [...backlog.allEpics.values()]
    .map((ep) => {
      // Bar width counts each task's own progress (subtasks, ticked criteria); the text keeps done/total.
      const done = ep.children.filter((t) => t.status === "done").length;
      const pct = Math.round((epicProgress(ep, tasks) ?? 0) * 100);
      const bar = `<span class="bar-track"><span class="bar-fill" style="width:${pct}%;background:${STATUS_COLORS.done}"></span></span><span class="bar-num">${pct}% <span class="muted">${done}/${ep.children.length} done</span></span>`;
      return `<button class="row" data-id="${escapeHtml(ep.id)}"><span class="row-title"><span class="id">${escapeHtml(ep.id)}</span> ${escapeHtml(ep.name)}</span>${bar}</button>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${opts.cspSource} 'unsafe-inline'; script-src 'nonce-${opts.nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root { --muted: var(--vscode-descriptionForeground); --border: var(--vscode-widget-border, var(--vscode-editorWidget-border)); }
  * { box-sizing: border-box; }
  body { background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); font-family: var(--vscode-font-family, system-ui); font-size: 13px; line-height: 1.5; padding: 20px 24px; margin: 0; }
  header { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0 0 10px; font-weight: 600; }
  .muted { color: var(--muted); }
  .id { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; color: var(--muted); }
  .stats { display: flex; gap: 28px; flex-wrap: wrap; margin: 16px 0 20px; }
  .stat { display: flex; flex-direction: column; }
  .stat-num { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 14px; }
  .card { border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; }
  .bar-row, .row { display: grid; grid-template-columns: minmax(90px, 0.6fr) 1fr auto; align-items: center; gap: 10px; padding: 3px 0; }
  .row { grid-template-columns: minmax(160px, 1.2fr) 1fr auto; width: 100%; background: none; border: none; border-radius: 4px; color: inherit; font: inherit; text-align: left; padding: 5px 6px; cursor: pointer; }
  .row:hover { background: var(--vscode-list-hoverBackground); }
  .row-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-track { height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--border) 50%, transparent); overflow: hidden; }
  .bar-fill { display: block; height: 100%; border-radius: 4px; }
  .bar-num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
  button.action { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; border-radius: 4px; padding: 5px 12px; cursor: pointer; font-size: 12px; }
  button.action:hover { background: var(--vscode-button-secondaryHoverBackground); }
</style>
</head>
<body>
  <header>
    <h1>${escapeHtml(backlog.current.config.name || backlog.current.config.project_id)} <span class="muted">Dashboard</span></h1>
    ${opts.hasMarkdown ? `<button class="action" id="open-md">Open backlog.md</button>` : ""}
  </header>
  <div class="stats">${stats}</div>
  <div class="grid">${statusBars}${priorityBars}${typeBars}</div>
  ${sprintRows ? `<section class="card" style="margin-bottom:14px"><h2>Sprints · story points</h2>${sprintRows}</section>` : ""}
  ${epicRows ? `<section class="card"><h2>Epics · progress</h2>${epicRows}</section>` : ""}
  <script nonce="${opts.nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('.row').forEach(function (el) {
      el.addEventListener('click', function () { vscode.postMessage({ type: 'openTask', id: el.getAttribute('data-id') }); });
    });
    const md = document.getElementById('open-md');
    if (md) md.addEventListener('click', function () { vscode.postMessage({ type: 'openMarkdown' }); });
  </script>
</body>
</html>`;
}
