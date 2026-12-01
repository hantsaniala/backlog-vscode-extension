import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import { STATUS_COLORS as STATUS_HEX, TYPE_COLORS as TYPE_HEX } from "./dashboard";
import {
  childrenOf,
  GroupBy,
  groupTasks,
  nestTasks,
  progressRingSvg,
  progressText,
  ringStep,
  sprintPhase,
  TaskGroup,
  taskProgress,
} from "./grouping";
import { taskMatchesFilter, taskPassesStateFilter } from "./parser";
import {
  Backlog,
  Epic,
  Priority,
  PRIORITY_LABELS,
  Sprint,
  STATUS_LABELS,
  Status,
  Task,
  TYPE_LABELS,
  labelOf,
} from "./types";

export type NodeKind = "project" | "group" | "epic" | "sprint" | "task";

export interface BacklogNode {
  kind: NodeKind;
  /** Stable tree id (project root + group + task path), so expand state survives reloads. */
  id: string;
  label: string;
  description?: string;
  /** The project this node belongs to. */
  backlog: Backlog;
  group?: TaskGroup;
  task?: Task;
  epic?: Epic;
  sprint?: Sprint;
  /** Visible child tasks (roots of the nesting) and the nesting itself. */
  tasks?: Task[];
  nest?: Map<string, Task[]>;
  /** Whether task rows under this node lead with their status (groups that mix statuses). */
  showStatus?: boolean;
  /** Parent tasks: subtask-aware completion, drawn as a ring icon. */
  progress?: number;
}

/** Theme color ids, matching the dashboard's palette. */
const STATUS_COLORS: Record<string, string> = {
  todo: "charts.blue",
  "in-progress": "charts.yellow",
  review: "charts.purple",
  "on-hold": "descriptionForeground",
  done: "charts.green",
  cancelled: "charts.red",
  closed: "descriptionForeground",
};
const TYPE_COLORS: Record<string, string> = {
  bug: "charts.red",
  story: "charts.purple",
  task: "charts.blue",
  spike: "charts.yellow",
  chore: "descriptionForeground",
};
const PRIORITY_COLORS: Record<string, string> = {
  critical: "charts.red",
  high: "charts.orange",
  medium: "charts.blue",
  low: "descriptionForeground",
};

function colored(icon: string, colorId: string | undefined): vscode.ThemeIcon {
  return new vscode.ThemeIcon(icon, colorId ? new vscode.ThemeColor(colorId) : undefined);
}

/** URI scheme whose query carries a task's priority, for PriorityDecorationProvider. */
const TASK_SCHEME = "backlog-task";

/** Colors a task's label (its ID) by priority, like the backlog CLI does. */
export class PriorityDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== TASK_SCHEME) return undefined;
    const color = PRIORITY_COLORS[uri.query];
    return color
      ? new vscode.FileDecoration(undefined, `Priority: ${labelOf(PRIORITY_LABELS, uri.query)}`, new vscode.ThemeColor(color))
      : undefined;
  }
}

const STATUS_ICONS: Record<string, string> = {
  todo: "circle-outline",
  // Not "loading": VS Code always spins that codicon, so the group looked stuck loading.
  "in-progress": "play-circle",
  review: "eye",
  "on-hold": "circle-slash",
  done: "check",
  cancelled: "close",
  closed: "archive",
};
const PRIORITY_ICONS: Record<string, string> = { critical: "flame", high: "arrow-up", medium: "dash", low: "arrow-down" };
const TYPE_ICONS: Record<string, string> = { bug: "bug", story: "book", spike: "zap", chore: "tools" };

function groupIcon(group: TaskGroup): vscode.ThemeIcon {
  if (group.none) return colored("inbox", "descriptionForeground");
  if (group.status) return colored(STATUS_ICONS[group.status] ?? "question", STATUS_COLORS[group.status]);
  if (group.priority) return colored(PRIORITY_ICONS[group.priority], PRIORITY_COLORS[group.priority]);
  if (group.key.startsWith("@")) return new vscode.ThemeIcon("account");
  return new vscode.ThemeIcon("question");
}

/**
 * A project's folder as VS Code's Explorer would name it: the path of the
 * folder holding `.backlog`, relative to its workspace folder (prefixed with
 * that folder's name in a multi-root workspace).
 */
export function folderLabel(backlogRoot: string): string {
  const dir = path.dirname(backlogRoot);
  const uri = vscode.Uri.file(dir);
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) return path.basename(dir); // found above the workspace folder
  const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  if (folder.uri.fsPath === dir) return folder.name;
  return vscode.workspace.asRelativePath(uri, multiRoot);
}

function taskTooltip(task: Task, backlog: Backlog): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown("**");
  md.appendText(`${task.id} — ${task.summary}`);
  md.appendMarkdown("**\n\n");
  const rows: [string, unknown][] = [
    ["Status", labelOf(STATUS_LABELS, task.status)],
    ["Type", labelOf(TYPE_LABELS, task.type)],
    ["Priority", labelOf(PRIORITY_LABELS, task.priority)],
    ["Severity", task.severity],
    ["Assignee", task.assignee],
    ["Story points", task.story_points],
    ["Sprint", task.sprint],
    ["Epic", task.epic],
    ["Due", task.due_date],
    ["Project", task.projectID !== backlog.current.config.project_id ? `${task.projectID} (external)` : null],
  ];
  for (const [label, value] of rows) {
    if (value === null || value === undefined || value === "") continue;
    md.appendMarkdown(`${label}: `);
    md.appendText(String(value));
    md.appendMarkdown("  \n");
  }
  return md;
}

export class BacklogTreeProvider implements vscode.TreeDataProvider<BacklogNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<BacklogNode | undefined | null>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private backlogs: Backlog[] = [];
  private groupBy: GroupBy = "status";

  /** @param iconDir where generated ring icons are cached; without it, rows keep their codicon. */
  constructor(private readonly iconDir?: string) {}

  /**
   * A progress ring as a file icon. Tree icons are drawn at a fixed size,
   * unlike text glyphs whose size depends on the font. Cached per color and step.
   */
  private ringIcon(value: number | null | undefined, color: string | undefined): vscode.Uri | undefined {
    if (value === null || value === undefined || !color || !this.iconDir) return undefined;
    const step = ringStep(value);
    const file = path.join(this.iconDir, `ring-${color.replace("#", "")}-${step}.svg`);
    try {
      if (!fs.existsSync(file)) {
        fs.mkdirSync(this.iconDir, { recursive: true });
        fs.writeFileSync(file, progressRingSvg(step, color));
      }
      return vscode.Uri.file(file);
    } catch {
      return undefined; // unwritable storage: keep the codicon
    }
  }
  private filter = "";
  private statuses: Status[] = [];
  private priorities: Priority[] = [];

  setBacklogs(backlogs: Backlog[]): void {
    this.backlogs = backlogs;
    this._onDidChangeTreeData.fire(undefined);
  }

  /** One loaded backlog per `.backlog` folder found in the workspace. */
  getBacklogs(): Backlog[] {
    return this.backlogs;
  }

  setGroupBy(groupBy: GroupBy): void {
    this.groupBy = groupBy;
    this._onDidChangeTreeData.fire(undefined);
  }

  getGroupBy(): GroupBy {
    return this.groupBy;
  }

  /** Set the tree-search filter and re-render the tree. */
  setFilter(filter: string): void {
    this.filter = filter;
    this._onDidChangeTreeData.fire(undefined);
  }

  clearFilter(): void {
    if (this.filter.trim() === "") return;
    this.filter = "";
    this._onDidChangeTreeData.fire(undefined);
  }

  getFilter(): string {
    return this.filter;
  }

  /** Set the status/priority filter (empty arrays = no constraint). */
  setStateFilter(statuses: Status[], priorities: Priority[]): void {
    this.statuses = statuses;
    this.priorities = priorities;
    this._onDidChangeTreeData.fire(undefined);
  }

  getStatuses(): Status[] {
    return this.statuses;
  }

  getPriorities(): Priority[] {
    return this.priorities;
  }

  /** Clear the text search and the status/priority filter at once. */
  clearAllFilters(): void {
    if (!this.hasActiveFilter()) return;
    this.filter = "";
    this.statuses = [];
    this.priorities = [];
    this._onDidChangeTreeData.fire(undefined);
  }

  /** True while any filter (text, status, or priority) is active. */
  hasActiveFilter(): boolean {
    return (
      this.filter.trim() !== "" ||
      this.statuses.length > 0 ||
      this.priorities.length > 0
    );
  }

  /** Whether a task survives the text search AND the status/priority filter. */
  isTaskVisible(task: Task): boolean {
    return (
      taskMatchesFilter(task, this.filter) &&
      taskPassesStateFilter(task, this.statuses, this.priorities)
    );
  }

  /** Number of tasks visible under the current filters. */
  visibleTaskCount(): number {
    let count = 0;
    for (const backlog of this.backlogs) {
      for (const task of backlog.allTasks) {
        if (this.isTaskVisible(task)) count++;
      }
    }
    return count;
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: BacklogNode): vscode.TreeItem {
    const item = new vscode.TreeItem(element.label);
    item.id = element.id;
    item.description = element.description;
    item.contextValue = element.kind;
    const hasChildren = (element.tasks?.length ?? 0) > 0;
    const state = (expanded: boolean) =>
      !hasChildren
        ? vscode.TreeItemCollapsibleState.None
        : expanded
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed;

    switch (element.kind) {
      case "project":
        item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        item.iconPath = new vscode.ThemeIcon("root-folder");
        item.tooltip = element.backlog.current.root;
        break;
      case "group":
        item.collapsibleState = state(element.group!.expanded);
        item.iconPath = groupIcon(element.group!);
        break;
      case "epic":
        item.collapsibleState = state(element.group!.expanded);
        item.iconPath =
          this.ringIcon(element.group!.progress, STATUS_HEX[element.epic!.status]) ??
          colored("layers", STATUS_COLORS[element.epic!.status]);
        item.tooltip = `${element.epic!.id} · ${labelOf(STATUS_LABELS, element.epic!.status)}`;
        item.command = { command: "backlog.openDetail", title: "Open Detail View", arguments: [element.epic!.id] };
        break;
      case "sprint": {
        const phase = sprintPhase(element.sprint!, new Date().toISOString().slice(0, 10));
        item.collapsibleState = state(element.group!.expanded);
        item.iconPath = colored("milestone", phase === 0 ? "charts.green" : phase === 2 ? "descriptionForeground" : undefined);
        item.tooltip = [element.sprint!.goal, element.sprint!.start && `${element.sprint!.start} → ${element.sprint!.end ?? "?"}`]
          .filter(Boolean)
          .join("\n") || element.sprint!.name;
        item.command = { command: "backlog.openDetail", title: "Open Detail View", arguments: [element.sprint!.id] };
        break;
      }
      case "task": {
        const task = element.task!;
        item.collapsibleState = state(true);
        item.iconPath =
          this.ringIcon(element.progress, TYPE_HEX[task.type as keyof typeof TYPE_HEX]) ??
          colored(TYPE_ICONS[task.type] ?? "checklist", TYPE_COLORS[task.type]);
        item.resourceUri = vscode.Uri.from({ scheme: TASK_SCHEME, path: `/${task.id}`, query: task.priority });
        item.tooltip = taskTooltip(task, element.backlog);
        item.command = { command: "backlog.openDetail", title: "Open Detail View", arguments: [task.id] };
        break;
      }
    }
    return item;
  }

  getChildren(element?: BacklogNode): BacklogNode[] {
    if (!element) {
      if (this.backlogs.length === 1) return this.groupNodes(this.backlogs[0]);
      return this.backlogs
        .filter((b) => !this.hasActiveFilter() || b.allTasks.some((t) => this.isTaskVisible(t)))
        .map((b) => ({
          kind: "project" as const,
          id: b.current.root,
          label: folderLabel(b.current.root),
          description: [b.current.config.name, b.current.config.project_id].filter(Boolean).join(" · "),
          backlog: b,
        }));
    }
    if (element.kind === "project") return this.groupNodes(element.backlog);
    return (element.tasks ?? []).map((task) => this.taskNode(task, element));
  }

  /** The top-level groups of one project for the current "Group by" mode. */
  private groupNodes(backlog: Backlog): BacklogNode[] {
    const filtering = this.hasActiveFilter();
    const root = backlog.current.root;
    const nodes: BacklogNode[] = [];
    for (const group of groupTasks(backlog, this.groupBy)) {
      const visible = group.tasks.filter((t) => this.isTaskVisible(t));
      if (filtering && visible.length === 0) continue;
      const { roots, children } = nestTasks(visible);
      const count = visible.length !== group.tasks.length ? `${visible.length}/${group.tasks.length}` : `${visible.length}`;
      const kind = group.epic ? "epic" : group.sprint ? "sprint" : "group";
      nodes.push({
        kind,
        id: `${root}|${this.groupBy}|${group.key}`,
        // Epics and sprints carry their progress in the description instead of a count.
        label: kind === "group" ? `${group.label} (${count})` : group.label,
        description: group.description,
        backlog,
        group,
        epic: group.epic,
        sprint: group.sprint,
        tasks: roots,
        nest: children,
        showStatus: this.groupBy !== "status" || group.status === "closed" || group.status === "other",
      });
    }
    return nodes;
  }

  private taskNode(task: Task, parent: BacklogNode): BacklogNode {
    const backlog = parent.backlog;
    // Bars only on parents, like the backlog CLI; the value counts each subtask's own progress.
    const progress = childrenOf(task, backlog.allTasks).length ? taskProgress(task, backlog.allTasks) : null;
    const external = task.projectID !== backlog.current.config.project_id;
    const description = [
      parent.showStatus ? labelOf(STATUS_LABELS, task.status) : null,
      external ? `↗ ${task.projectID}` : null,
      task.summary,
      task.assignee ? `@${task.assignee}` : null,
      task.story_points != null ? `${task.story_points} pt${task.story_points === 1 ? "" : "s"}` : null,
      progress !== null ? progressText(progress) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      kind: "task",
      id: `${parent.id}/${task.id}`,
      label: task.id,
      description,
      backlog,
      task,
      tasks: parent.nest?.get(task.id) ?? [],
      nest: parent.nest,
      showStatus: parent.showStatus,
      progress: progress ?? undefined,
    };
  }
}
