import * as vscode from "vscode";

import { escapeHtml, linkIds, renderMarkdown, sprintPoints } from "./dashboard";
import { childrenOf, criteriaCount, epicProgress, taskProgress } from "./grouping";
import { extractSection } from "./parser";
import {
  Backlog,
  Epic,
  PRIORITY_LABELS,
  Sprint,
  STATUS_LABELS,
  Task,
  TYPE_LABELS,
  labelOf,
} from "./types";

export interface DetailField {
  label: string;
  value: string;
  /** The value is an item id (parent, epic, sprint) and renders as a link. */
  link?: boolean;
}

export interface DetailRelation {
  label: string;
  ids: string[];
}

export interface DetailProgress {
  /** 0 to 1, counting each subtask's own progress. */
  value: number;
  /** What it is measured from, e.g. "1/2 subtasks done". */
  basis: string;
}

export interface DetailItem {
  kind: "task" | "epic" | "sprint";
  id: string;
  title: string;
  statusBadge: string;
  typeBadge?: string;
  priority?: string;
  severity?: string | null;
  summary: string;
  description: string;
  acceptanceCriteria: string;
  labels: string[];
  components: string[];
  fields: DetailField[];
  relations: DetailRelation[];
  /** Every task, epic and sprint id (and sprint name) that can be opened. */
  knownIds: string[];
  progress?: DetailProgress;
}

export function buildDetailItem(item: Task | Epic | Sprint, backlog: Backlog): DetailItem {
  const knownIds = [
    ...backlog.allTasks.map((t) => t.id),
    ...backlog.allEpics.keys(),
    ...backlog.current.sprints.flatMap((s) => [s.id, s.name]),
  ];
  return { ...buildItem(item, backlog), knownIds };
}

/** Progress of a task with subtasks or acceptance criteria; undefined when there is nothing to measure. */
function taskDetailProgress(task: Task, all: Task[]): DetailProgress | undefined {
  const value = taskProgress(task, all);
  if (value === null) return undefined;
  const kids = childrenOf(task, all).filter((t) => t.status !== "cancelled");
  if (kids.length) return { value, basis: `${kids.filter((t) => t.status === "done").length}/${kids.length} subtasks done` };
  const criteria = criteriaCount(task);
  return { value, basis: criteria.total ? `${criteria.done}/${criteria.total} criteria checked` : "done" };
}

function epicDetailProgress(epic: Epic, all: Task[]): DetailProgress | undefined {
  const value = epicProgress(epic, all);
  if (value === null) return undefined;
  const open = epic.children.filter((t) => t.status !== "cancelled");
  return { value, basis: `${open.filter((t) => t.status === "done").length}/${open.length} tasks done` };
}

/** Ids from both directions: the task's own list plus tasks pointing back at it. */
function both(own: string[], others: Task[], pointsBack: (t: Task) => boolean): string[] {
  return [...new Set([...own, ...others.filter(pointsBack).map((t) => t.id)])];
}

function buildItem(item: Task | Epic | Sprint, backlog: Backlog): Omit<DetailItem, "knownIds"> {
  if ("summary" in item) {
    const task = item as Task;
    const fields: DetailField[] = [
      { label: "Status", value: labelOf(STATUS_LABELS, task.status) },
      { label: "Type", value: labelOf(TYPE_LABELS, task.type) },
      { label: "Priority", value: labelOf(PRIORITY_LABELS, task.priority) },
    ];
    if (task.type === "bug" && task.severity) {
      fields.push({ label: "Severity", value: task.severity });
    }
    fields.push(
      { label: "Assignee", value: task.assignee ?? "—" },
      { label: "Reporter", value: task.reporter ?? "—" },
      { label: "Story points", value: task.story_points != null ? String(task.story_points) : "—" },
      { label: "Sprint", value: task.sprint ?? "—", link: true },
      { label: "Epic", value: task.epic ?? "—", link: true },
      { label: "Due date", value: task.due_date ?? "—" },
      { label: "Created", value: task.created ?? "—" },
      { label: "Updated", value: task.updated ?? "—" },
      { label: "Fix version", value: task.fix_version ?? "—" },
      { label: "Resolution", value: task.resolution ?? "—" },
      { label: "Parent", value: task.parent ?? "—", link: true }
    );
    const all = backlog.allTasks;
    const relations: DetailRelation[] = [
      { label: "Parent", ids: task.parent ? [task.parent] : [] },
      { label: "Epic", ids: task.epic ? [task.epic] : [] },
      { label: "Depends on", ids: task.depends_on },
      { label: "Blocked by", ids: all.filter((t) => t.blocks.includes(task.id)).map((t) => t.id) },
      { label: "Blocks", ids: task.blocks },
      { label: "Related to", ids: both(task.related_to, all, (t) => t.related_to.includes(task.id)) },
      { label: "Children", ids: both(task.children, all, (t) => t.parent === task.id) },
    ].filter((r) => r.ids.length > 0);

    return {
      kind: "task",
      id: task.id,
      title: task.summary || task.id,
      statusBadge: labelOf(STATUS_LABELS, task.status),
      typeBadge: labelOf(TYPE_LABELS, task.type),
      priority: labelOf(PRIORITY_LABELS, task.priority),
      severity: task.severity ?? null,
      summary: task.summary,
      description: task.description,
      acceptanceCriteria: extractSection(task.body, "## Acceptance Criteria"),
      labels: task.labels,
      components: task.components,
      fields,
      relations,
      progress: taskDetailProgress(task, all),
    };
  }

  if ("goal" in item) {
    const sprint = item as Sprint;
    const { total, completed } = sprintPoints(backlog.allTasks, sprint);
    return {
      kind: "sprint",
      id: sprint.id,
      title: sprint.name || sprint.id,
      statusBadge: "Sprint",
      typeBadge: sprint.id,
      summary: sprint.goal ?? "",
      description: sprint.goal ?? "",
      acceptanceCriteria: "",
      labels: [],
      components: [],
      fields: [
        { label: "Start", value: sprint.start ?? "—" },
        { label: "End", value: sprint.end ?? "—" },
        { label: "Goal", value: sprint.goal ?? "—" },
        { label: "Created", value: sprint.created ?? "—" },
        { label: "Total points", value: String(total) },
        { label: "Completed points", value: String(completed) },
      ],
      relations: [],
    };
  }

  // Epics have a `name` (sprints are handled above via `goal`).
  const epic = item as Epic;
  const storyCount = epic.children.filter((c) => c.type === "story").length;
  return {
    kind: "epic",
    id: epic.id,
    title: epic.name || epic.id,
    statusBadge: labelOf(STATUS_LABELS, epic.status),
    typeBadge: "Epic",
    priority: labelOf(PRIORITY_LABELS, epic.priority),
    summary: epic.name,
    description: epic.body,
    acceptanceCriteria: "",
    labels: epic.labels,
    components: [],
    fields: [
      { label: "Status", value: labelOf(STATUS_LABELS, epic.status) },
      { label: "Priority", value: labelOf(PRIORITY_LABELS, epic.priority) },
      { label: "Tasks", value: String(epic.children.length) },
      { label: "Stories", value: String(storyCount) },
      { label: "Due date", value: epic.due_date ?? "—" },
      { label: "Created", value: epic.created ?? "—" },
      { label: "Updated", value: epic.updated ?? "—" },
    ],
    relations: epic.children.length > 0 ? [{ label: "Tasks", ids: epic.children.map((c) => c.id) }] : [],
    progress: epicDetailProgress(epic, backlog.allTasks),
  };
}

export class BacklogDetailPanel {
  static currentPanel: BacklogDetailPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static createOrShow(extensionUri: vscode.Uri, item: DetailItem): void {
    if (BacklogDetailPanel.currentPanel) {
      BacklogDetailPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
      BacklogDetailPanel.currentPanel.render(item);
      return;
    }
    BacklogDetailPanel.currentPanel = new BacklogDetailPanel(extensionUri, item);
  }

  private constructor(extensionUri: vscode.Uri, item: DetailItem) {
    this.panel = vscode.window.createWebviewPanel(
      "backlogDetail",
      `Backlog: ${item.id}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media")],
      }
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (message: { type: string; id?: string; kind?: string; text?: string }) => {
        if (message.type === "openTask" && message.id) {
          void vscode.commands.executeCommand("backlog.openDetail", message.id);
        } else if (message.type === "saveDescription" && message.id && message.kind) {
          void vscode.commands.executeCommand("backlog.saveDescription", message);
        } else if (message.type === "openFile" && message.id && message.kind) {
          void vscode.commands.executeCommand("backlog.openFile", {
            id: message.id,
            kind: message.kind,
          });
        }
      },
      null,
      this.disposables
    );

    this.render(item);
  }

  private render(item: DetailItem): void {
    this.panel.title = `Backlog: ${item.id}`;
    this.panel.webview.html = this.getHtml(item);
  }

  private getHtml(item: DetailItem): string {
    const nonce = getNonce();
    const badgeTone = badgeToneFor(item.statusBadge, item.kind);

    const chips = [
      ...item.labels.map((l) => `<span class="chip chip-label">${escapeHtml(l)}</span>`),
      ...item.components.map((c) => `<span class="chip chip-component">${escapeHtml(c)}</span>`),
    ].join("");

    const known = new Set(item.knownIds);
    // A reference to an item that does not exist is shown struck through, not as a dead link.
    const ref = (id: string) =>
      known.has(id)
        ? `<button class="rel" data-id="${escapeHtml(id)}">${escapeHtml(id)}</button>`
        : `<span class="ref-missing" title="Not found in this backlog">${escapeHtml(id)}</span>`;

    const fieldsHtml = item.fields
      .map((f) => `<div class="field"><span class="field-label">${escapeHtml(f.label)}</span><span class="field-value">${f.link && f.value !== "—" ? ref(f.value) : escapeHtml(f.value)}</span></div>`)
      .join("");

    const relationsHtml = item.relations
      .map(
        (r) => `
        <div class="relation">
          <span class="relation-label">${escapeHtml(r.label)}</span>
          <span class="relation-chips">
            ${r.ids.map(ref).join("")}
          </span>
        </div>`
      )
      .join("");

    const criteriaHtml = item.acceptanceCriteria ? linkIds(renderMarkdown(item.acceptanceCriteria), known, item.id) : "";

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${this.panel.webview.cspSource} https: data:; style-src ${this.panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-editor-foreground);
    --muted: var(--vscode-descriptionForeground);
    --border: var(--vscode-widget-border, var(--vscode-editorWidget-border));
    --accent: var(--vscode-textLink-foreground);
    --badge-bg: var(--vscode-badge-background);
    --badge-fg: var(--vscode-badge-foreground);
  }
  * { box-sizing: border-box; }
  body { background: var(--bg); color: var(--fg); font-family: var(--vscode-font-family, system-ui); font-size: 13px; line-height: 1.55; padding: 20px 24px; margin: 0; }
  .id-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .id { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; color: var(--muted); letter-spacing: 0.04em; }
  h1 { font-size: 20px; font-weight: 600; margin: 10px 0 4px; line-height: 1.3; }
  .badge { display: inline-block; padding: 1px 9px; border-radius: 10px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; background: var(--badge-bg); color: var(--badge-fg); }
  .tone-todo { background: #0a6bb5; color: #ffffff; }
  .tone-in-progress { background: #a56a00; color: #ffffff; }
  .tone-review { background: #6c3bbf; color: #ffffff; }
  .tone-on-hold { background: #565f66; color: #ffffff; }
  .tone-done { background: #1e7a34; color: #ffffff; }
  .tone-cancelled { background: #b42323; color: #ffffff; }
  .badge.outline { background: transparent; color: var(--muted); border: 1px solid currentColor; padding: 0 8px; }
  .type-bug, .prio-critical { color: #f14c4c !important; }
  .type-story, .type-epic { color: #b180d7 !important; }
  .type-task, .prio-medium { color: #3794ff !important; }
  .type-spike { color: #cca700 !important; }
  .prio-high { color: #e8833a !important; }
  .type-chore, .prio-low { color: var(--muted) !important; }
  .tone-sprint { background: var(--badge-bg); color: var(--badge-fg); }
  .progress { display: flex; align-items: center; gap: 10px; margin: 4px 0 14px; }
  .progress-track { flex: 0 1 260px; height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--border) 60%, transparent); overflow: hidden; }
  .progress-fill { display: block; height: 100%; border-radius: 4px; background: #3fb950; }
  .progress-label { color: var(--muted); font-size: 12px; }
  .progress-label strong { color: var(--fg); }
  .chips { margin: 10px 0 18px; display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { padding: 2px 10px; border-radius: 10px; font-size: 11px; border: 1px solid var(--border); }
  .chip-label { color: var(--muted); }
  .chip-component { color: var(--accent); }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 22px 0 8px; font-weight: 600; }
  .section { border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; }
  .section p { margin: 6px 0; }
  .section ul { margin: 6px 0; padding-left: 20px; }
  .muted { color: var(--muted); }
  .fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 2px 18px; }
  .field { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; border-bottom: 1px solid color-mix(in srgb, var(--border) 40%, transparent); }
  .field-label { color: var(--muted); white-space: nowrap; }
  .field-value { font-weight: 500; text-align: right; word-break: break-word; }
  .relation { margin-bottom: 8px; }
  .relation-label { color: var(--muted); font-size: 12px; margin-right: 10px; }
  .rel { background: transparent; color: var(--accent); border: 1px solid var(--border); border-radius: 10px; padding: 2px 9px; margin: 2px 4px 2px 0; font-size: 11px; font-family: var(--vscode-editor-font-family, monospace); cursor: pointer; }
  .rel:hover { background: var(--vscode-list-hoverBackground); border-color: var(--accent); }
  .field-value .rel { margin: 0; }
  .markdown .rel { margin: 0 1px; padding: 0 6px; font-size: 0.92em; }
  .ref-missing { display: inline-block; margin: 2px 4px 2px 0; padding: 2px 9px; font-size: 11px; font-family: var(--vscode-editor-font-family, monospace); color: var(--muted); text-decoration: line-through; }
  footer { margin-top: 26px; }
  h2 .edit { float: right; background: none; border: 1px solid var(--border); border-radius: 4px; color: var(--accent); font-size: 11px; padding: 1px 10px; cursor: pointer; text-transform: none; letter-spacing: 0; }
  h2 .edit:hover { border-color: var(--accent); }
  [hidden] { display: none !important; }
  .markdown > :first-child { margin-top: 0; }
  .markdown > :last-child { margin-bottom: 0; }
  .markdown code { font-family: var(--vscode-editor-font-family, monospace); background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  .markdown pre { background: var(--vscode-textCodeBlock-background); padding: 8px 10px; border-radius: 4px; overflow-x: auto; }
  .markdown pre code { padding: 0; background: none; }
  .markdown a { color: var(--accent); }
  .markdown img { max-width: 100%; }
  .markdown table { border-collapse: collapse; margin: 8px 0; }
  .markdown th, .markdown td { border: 1px solid var(--border); padding: 4px 10px; text-align: left; }
  .markdown th { font-weight: 600; }
  .markdown blockquote { margin: 8px 0; padding: 2px 12px; border-left: 3px solid var(--border); color: var(--muted); }
  .markdown hr { border: none; border-top: 1px solid var(--border); }
  .markdown li:has(> input[type="checkbox"]), .markdown li:has(> p > input[type="checkbox"]) { list-style: none; margin-left: -20px; }
  .markdown input[type="checkbox"] { margin: 0 6px 0 0; vertical-align: middle; }
  textarea { width: 100%; resize: vertical; font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--border)); border-radius: 4px; padding: 8px; }
  textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
  .edit-actions { margin-top: 8px; }
  button.action.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.action { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 4px; padding: 6px 14px; cursor: pointer; font-size: 12px; }
  button.action:hover { background: var(--vscode-button-hoverBackground); }
</style>
</head>
<body>
  <div class="id-line">
    <span class="id">${escapeHtml(item.id)}</span>
    <span class="badge tone-${badgeTone}">${escapeHtml(item.statusBadge)}</span>
    ${item.typeBadge ? `<span class="badge outline type-${escapeHtml(item.typeBadge.toLowerCase())}">${escapeHtml(item.typeBadge)}</span>` : ""}
    ${item.priority ? `<span class="badge outline prio-${escapeHtml(item.priority.toLowerCase())}">${escapeHtml(item.priority)}</span>` : ""}
    ${item.severity ? `<span class="badge">${escapeHtml(item.severity)}</span>` : ""}
  </div>
  <h1>${escapeHtml(item.title)}</h1>
  ${chips ? `<div class="chips">${chips}</div>` : ""}
  ${item.progress ? `<div class="progress" title="Counts each subtask's own progress (its subtasks or ticked criteria)"><span class="progress-track"><span class="progress-fill" style="width:${Math.round(item.progress.value * 100)}%"></span></span><span class="progress-label"><strong>${Math.round(item.progress.value * 100)}%</strong> · ${escapeHtml(item.progress.basis)}</span></div>` : ""}

  ${item.kind !== "sprint" ? `<h2>Description <button class="edit" id="edit-desc">Edit</button></h2>
  <div class="section markdown" id="desc-view">${item.description ? linkIds(renderMarkdown(item.description), known, item.id) : '<p class="muted">No description.</p>'}</div>
  <div id="desc-edit" hidden>
    <textarea id="desc-text" rows="14" spellcheck="true">${escapeHtml(item.description)}</textarea>
    <div class="edit-actions"><button class="action" id="desc-save">Save</button> <button class="action secondary" id="desc-cancel">Cancel</button></div>
  </div>` : item.description ? `<h2>Description</h2><div class="section markdown">${renderMarkdown(item.description)}</div>` : ""}

  ${criteriaHtml ? `<h2>Acceptance Criteria</h2><div class="section markdown">${criteriaHtml}</div>` : ""}

  <h2>Details</h2>
  <div class="fields">${fieldsHtml}</div>

  ${relationsHtml ? `<h2>Relations</h2><div class="section">${relationsHtml}</div>` : ""}

  <footer><button class="action" id="open-file">Open file</button></footer>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('open-file').addEventListener('click', function () {
      vscode.postMessage({ type: 'openFile', id: ${JSON.stringify(item.id)}, kind: ${JSON.stringify(item.kind)} });
    });
    const editBtn = document.getElementById('edit-desc');
    if (editBtn) {
      const view = document.getElementById('desc-view');
      const editor = document.getElementById('desc-edit');
      const text = document.getElementById('desc-text');
      const original = text.value;
      const toggle = function (editing) { view.hidden = editing; editor.hidden = !editing; editBtn.hidden = editing; };
      editBtn.addEventListener('click', function () { toggle(true); text.focus(); });
      document.getElementById('desc-cancel').addEventListener('click', function () { text.value = original; toggle(false); });
      document.getElementById('desc-save').addEventListener('click', function () {
        vscode.postMessage({ type: 'saveDescription', id: ${JSON.stringify(item.id)}, kind: ${JSON.stringify(item.kind)}, text: text.value });
      });
    }
    const rels = document.querySelectorAll('.rel');
    for (let i = 0; i < rels.length; i++) {
      rels[i].addEventListener('click', function () {
        vscode.postMessage({ type: 'openTask', id: this.getAttribute('data-id') });
      });
    }
  </script>
</body>
</html>`;
  }

  private dispose(): void {
    BacklogDetailPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const d = this.disposables.pop();
      if (d) d.dispose();
    }
  }
}

export function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function badgeToneFor(statusBadge: string, kind: DetailItem["kind"]): string {
  if (kind === "sprint") return "sprint";
  const status = Object.entries(STATUS_LABELS).find(([, label]) => label === statusBadge)?.[0];
  return status ?? "sprint";
}
