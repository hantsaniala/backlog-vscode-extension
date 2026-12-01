import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import { BacklogNode, BacklogTreeProvider, folderLabel, PriorityDecorationProvider } from "./backlogProvider";
import { renderDashboardHtml } from "./dashboard";
import { GROUP_BY_LABELS, GroupBy } from "./grouping";
import { BacklogDetailPanel, buildDetailItem, DetailItem, getNonce } from "./detailPanel";
import {
  findBacklogRoot,
  findBacklogRoots,
  loadBacklog,
  replaceSection,
  statusCounts,
  taskByID,
} from "./parser";
import {
  Backlog,
  Epic,
  PRIORITY_LABELS,
  PRIORITY_ORDER,
  Priority,
  Sprint,
  STATUS_LABELS,
  STATUS_ORDER,
  Status,
  Task,
} from "./types";

const NO_BACKLOG_MESSAGE =
  "No .backlog folder found in this workspace. Create a .backlog/ directory with a project.md and tasks/ to get started.";

let context: vscode.ExtensionContext;
let treeProvider: BacklogTreeProvider;
let treeView: vscode.TreeView<BacklogNode>;
let statusBar: vscode.StatusBarItem;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
let dashboardPanel: vscode.WebviewPanel | undefined;
/** `.backlog` root of the project the dashboard shows. */
let dashboardRoot: string | undefined;

type BacklogItem = Task | Epic | Sprint;

/** An item and the loaded backlog (project) it was found in. */
interface Found {
  item: BacklogItem;
  backlog: Backlog;
}

export function activate(extensionContext: vscode.ExtensionContext): void {
  context = extensionContext;

  treeProvider = new BacklogTreeProvider(path.join(context.globalStorageUri.fsPath, "icons"));
  treeView = vscode.window.createTreeView("backlog.tree", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(
    treeView,
    vscode.window.registerFileDecorationProvider(new PriorityDecorationProvider())
  );

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 60);
  statusBar.command = "backlog.tree.focus";
  context.subscriptions.push(statusBar);

  setGroupBy(context.workspaceState.get<GroupBy>("backlog.groupBy", "status"));
  updateFilterContext();

  context.subscriptions.push(
    vscode.commands.registerCommand("backlog.refresh", () => {
      void reload();
    }),
    vscode.commands.registerCommand("backlog.search", () => {
      void startSearch();
    }),
    vscode.commands.registerCommand("backlog.filterState", () => {
      void startStateFilter();
    }),
    vscode.commands.registerCommand("backlog.clearFilter", () => {
      treeProvider.clearAllFilters();
      updateFilterContext();
      refreshMessage();
    }),
    vscode.commands.registerCommand("backlog.openDetail", (id?: unknown) => {
      void openDetail(id);
    }),
    vscode.commands.registerCommand("backlog.openFile", (arg?: unknown) => {
      void openFile(arg);
    }),
    vscode.commands.registerCommand("backlog.openDashboard", (arg?: unknown) => {
      void openDashboard(arg);
    }),
    vscode.commands.registerCommand("backlog.groupBy", () => {
      void pickGroupBy();
    }),
    vscode.commands.registerCommand(
      "backlog.saveDescription",
      (arg: { id: string; kind: string; text: string }) => saveDescription(arg)
    )
  );

  // Watch every workspace folder for .backlog changes (including creation of
  // the folder itself) and re-parse on any change.
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, "**/.backlog/**")
    );
    watcher.onDidCreate(scheduleReload, null, context.subscriptions);
    watcher.onDidChange(scheduleReload, null, context.subscriptions);
    watcher.onDidDelete(scheduleReload, null, context.subscriptions);
    context.subscriptions.push(watcher);
  }
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => void reload())
  );

  void reload();
}

function scheduleReload(): void {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    void reload();
  }, 250);
}

/**
 * Every `.backlog` below each workspace folder; a folder with none below it
 * falls back to the nearest `.backlog` above it (the old behavior).
 */
function findWorkspaceBacklogRoots(): string[] {
  const roots = new Set<string>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const below = findBacklogRoots(folder.uri.fsPath);
    const above = below.length ? null : findBacklogRoot(folder.uri.fsPath);
    for (const root of above ? [above] : below) roots.add(root);
  }
  return [...roots];
}

async function reload(): Promise<void> {
  const backlogs: Backlog[] = [];
  const errors: string[] = [];
  for (const root of findWorkspaceBacklogRoots()) {
    // One broken project must not hide the others.
    try {
      backlogs.push(loadBacklog(root));
    } catch (err) {
      errors.push(`${root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  treeProvider.setBacklogs(backlogs);
  const failed = errors.length ? `Failed to load .backlog: ${errors.join("; ")}` : undefined;

  if (backlogs.length === 0) {
    treeView.message = failed ?? NO_BACKLOG_MESSAGE;
    statusBar.hide();
    return;
  }
  treeView.message = searchMessage() ?? failed;

  // A project that is both found on its own and linked as an external counts once.
  const unique = new Map<string, Task>();
  for (const b of backlogs) for (const t of b.allTasks) unique.set(`${t.projectID}:${t.id}`, t);
  const counts = statusCounts([...unique.values()]);
  statusBar.text = `$(checklist) Backlog — Todo ${counts.todo} · In Progress ${counts["in-progress"]} · Done ${counts.done}`;
  statusBar.tooltip = `Backlog at ${backlogs.map((b) => b.current.root).join("\n")}\nClick to open the Backlog view`;
  statusBar.show();
  renderDashboard();
}

/**
 * Resolve a command argument (an id, a tree node, or {id, kind}) to an item,
 * searching every loaded project in order.
 */
function findItem(arg: unknown): Found | undefined {
  let id: unknown = arg;
  let sprintOnly = false;
  let fromObject = false;
  if (arg && typeof arg === "object") {
    const node = arg as Partial<BacklogNode> & { id?: unknown; kind?: unknown };
    const direct = node.task ?? node.epic ?? node.sprint;
    id = direct ? direct.id : node.id;
    sprintOnly = !!node.sprint || node.kind === "sprint";
    fromObject = true;
  }
  if (typeof id !== "string") return undefined;
  for (const backlog of treeProvider.getBacklogs()) {
    const item = sprintOnly
      ? findSprint(backlog, id)
      : taskByID(backlog.allTasks, backlog.allEpics, id) ?? (fromObject ? undefined : findSprint(backlog, id));
    if (item) return { item, backlog };
  }
  return undefined;
}

function findSprint(backlog: Backlog, id: string): Sprint | undefined {
  return backlog.current.sprints.find((s) => s.id === id || s.name === id);
}

/**
 * Message for the view header while any filter is active: undefined when
 * there is something to show, or a "no tasks match" hint.
 */
function searchMessage(): string | undefined {
  if (treeProvider.getBacklogs().length === 0) return undefined;
  if (!treeProvider.hasActiveFilter()) return undefined;
  if (treeProvider.visibleTaskCount() > 0) return undefined;
  const text = treeProvider.getFilter().trim();
  return text !== ""
    ? `No tasks match "${text}"`
    : "No tasks match the selected status/priority filters";
}

/** Set the view-header message: filter hint, empty state, or nothing. */
function refreshMessage(): void {
  treeView.message = treeProvider.getBacklogs().length ? searchMessage() : NO_BACKLOG_MESSAGE;
}

/** Keep the `backlog.filterActive` context key in sync with the filters. */
function updateFilterContext(): void {
  void vscode.commands.executeCommand(
    "setContext",
    "backlog.filterActive",
    treeProvider.hasActiveFilter()
  );
}

async function startSearch(): Promise<void> {
  if (treeProvider.getBacklogs().length === 0) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }

  const input = vscode.window.createInputBox();
  input.title = "Backlog Search";
  input.placeholder =
    "Filter tasks by ID, summary, or label — Enter to keep, Esc to clear";
  input.value = treeProvider.getFilter();
  input.ignoreFocusOut = true; // keep live-filtering while the box is open

  let keepFilter = false;
  input.onDidChangeValue((value) => {
    treeProvider.setFilter(value);
    updateFilterContext();
    treeView.message = searchMessage();
  });
  input.onDidAccept(() => {
    keepFilter = true;
    input.dispose();
  });
  input.onDidHide(() => {
    if (keepFilter) return; // accepted — filter stays
    treeProvider.clearFilter();
    updateFilterContext();
    refreshMessage();
  });
  input.show();
}

async function startStateFilter(): Promise<void> {
  if (treeProvider.getBacklogs().length === 0) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }

  const currentStatuses = new Set(treeProvider.getStatuses());
  const currentPriorities = new Set(treeProvider.getPriorities());

  const picker = vscode.window.createQuickPick<vscode.QuickPickItem>();
  picker.title = "Backlog Filter — Status / Priority";
  picker.placeholder = "Toggle statuses and priorities to narrow the tree";
  picker.canSelectMany = true;
  picker.matchOnDescription = true;
  picker.ignoreFocusOut = true; // keep live-filtering while the picker is open

  const statusItems: vscode.QuickPickItem[] = STATUS_ORDER.map((s) => ({
    label: STATUS_LABELS[s],
    description: `status: ${s}`,
    picked: currentStatuses.has(s),
  }));
  const priorityItems: vscode.QuickPickItem[] = PRIORITY_ORDER.map((p) => ({
    label: PRIORITY_LABELS[p],
    description: `priority: ${p}`,
    picked: currentPriorities.has(p),
  }));

  picker.items = [
    { label: "Status", kind: vscode.QuickPickItemKind.Separator },
    ...statusItems,
    { label: "Priority", kind: vscode.QuickPickItemKind.Separator },
    ...priorityItems,
  ];

  picker.onDidChangeSelection((selected) => {
    const statuses: Status[] = selected
      .filter((i) => i.description?.startsWith("status: "))
      .map((i) => i.description!.slice("status: ".length) as Status);
    const priorities: Priority[] = selected
      .filter((i) => i.description?.startsWith("priority: "))
      .map((i) => i.description!.slice("priority: ".length) as Priority);
    treeProvider.setStateFilter(statuses, priorities);
    updateFilterContext();
    treeView.message = searchMessage();
  });
  picker.onDidAccept(() => picker.dispose());
  picker.onDidHide(() => picker.dispose());

  picker.show();
}

async function openDetail(id?: unknown): Promise<void> {
  if (treeProvider.getBacklogs().length === 0) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }
  const found = findItem(id);
  if (!found) {
    void vscode.window.showInformationMessage(
      "Select a task, epic, or sprint in the Backlog view."
    );
    return;
  }
  const detail: DetailItem = buildDetailItem(found.item, found.backlog);
  BacklogDetailPanel.createOrShow(context.extensionUri, detail);
}

/** Absolute path of an item's file, in whichever project (current or external) owns it. */
function sourcePath(backlog: Backlog, item: BacklogItem): string | undefined {
  for (const snap of [backlog.current, ...backlog.externals]) {
    if (snap.tasks.get(item.id) === item) return path.join(snap.root, "tasks", item.filename);
    if (snap.epics.get(item.id) === item) return path.join(snap.root, "epics", item.filename);
    if (snap.sprints.includes(item as Sprint)) return path.join(snap.root, "sprints", item.filename);
  }
  return undefined;
}

/** Write an edited description back: the task's "## Description" section, or an epic's whole body. */
async function saveDescription(arg: { id: string; kind: string; text: string }): Promise<void> {
  const found = findItem(arg);
  const file = found && arg.kind !== "sprint" ? sourcePath(found.backlog, found.item) : undefined;
  if (!file) {
    void vscode.window.showWarningMessage(`Cannot find the source file for ${arg.id}.`);
    return;
  }
  // Writing under an editor with unsaved changes would make VS Code show a save conflict.
  if (vscode.workspace.textDocuments.some((d) => d.uri.fsPath === file && d.isDirty)) {
    void vscode.window.showWarningMessage(
      `${path.basename(file)} has unsaved changes in an editor. Save or revert them first.`
    );
    return;
  }
  try {
    // Re-read at save time so changes made elsewhere since the panel opened are kept.
    const content = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, replaceSection(content, arg.kind === "task" ? "## Description" : null, arg.text));
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Failed to save ${arg.id}: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  await reload();
  await openDetail(arg.id);
}

async function openFile(arg?: unknown): Promise<void> {
  if (treeProvider.getBacklogs().length === 0) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }
  const found = findItem(arg);
  if (!found) {
    void vscode.window.showInformationMessage(
      "Select a task, epic, or sprint in the Backlog view."
    );
    return;
  }
  const file = sourcePath(found.backlog, found.item);
  if (!file || !fs.existsSync(file)) {
    void vscode.window.showWarningMessage(`Source file for ${found.item.id} not found.`);
    return;
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  await vscode.window.showTextDocument(doc, {
    preview: true,
    viewColumn: vscode.ViewColumn.Beside,
  });
}

function setGroupBy(groupBy: GroupBy): void {
  const mode = groupBy in GROUP_BY_LABELS ? groupBy : "status";
  treeProvider.setGroupBy(mode);
  treeView.description = `by ${GROUP_BY_LABELS[mode].toLowerCase()}`;
}

async function pickGroupBy(): Promise<void> {
  const current = treeProvider.getGroupBy();
  const picked = await vscode.window.showQuickPick(
    (Object.keys(GROUP_BY_LABELS) as GroupBy[]).map((mode) => ({
      label: GROUP_BY_LABELS[mode],
      description: mode === current ? "current" : undefined,
      mode,
    })),
    { title: "Backlog: Group By", placeHolder: "Group the sidebar tasks by…" }
  );
  if (!picked) return;
  setGroupBy(picked.mode);
  await context.workspaceState.update("backlog.groupBy", picked.mode);
}

/**
 * Open the dashboard for a project: the one given (a root path or a project
 * tree node), the only one, or one picked from a list.
 */
async function openDashboard(arg?: unknown): Promise<void> {
  const backlogs = treeProvider.getBacklogs();
  if (backlogs.length === 0) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }
  const given = typeof arg === "string" ? arg : (arg as Partial<BacklogNode> | undefined)?.backlog?.current.root;
  let backlog = backlogs.find((b) => b.current.root === given) ?? (backlogs.length === 1 ? backlogs[0] : undefined);
  if (!backlog) {
    const picked = await vscode.window.showQuickPick(
      backlogs.map((b) => ({
        label: folderLabel(b.current.root),
        description: [b.current.config.name, b.current.config.project_id].filter(Boolean).join(" · "),
        detail: b.current.root,
        b,
      })),
      { title: "Backlog: Open Dashboard", placeHolder: "Which project?" }
    );
    if (!picked) return;
    backlog = picked.b;
  }
  dashboardRoot = backlog.current.root;
  if (dashboardPanel) {
    dashboardPanel.reveal();
    renderDashboard();
    return;
  }
  dashboardPanel = vscode.window.createWebviewPanel(
    "backlogDashboard",
    "Backlog: Dashboard",
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [] }
  );
  dashboardPanel.onDidDispose(() => (dashboardPanel = undefined), null, context.subscriptions);
  dashboardPanel.webview.onDidReceiveMessage(
    (message: { type: string; id?: string }) => {
      if (message.type === "openTask" && message.id) {
        void vscode.commands.executeCommand("backlog.openDetail", message.id);
      } else if (message.type === "openMarkdown" && dashboardRoot) {
        void vscode.window.showTextDocument(vscode.Uri.file(path.join(dashboardRoot, "backlog.md")));
      }
    },
    null,
    context.subscriptions
  );
  renderDashboard();
}

/** Re-render the open dashboard from the latest parse (called on every reload). */
function renderDashboard(): void {
  const backlog = treeProvider.getBacklogs().find((b) => b.current.root === dashboardRoot);
  if (!dashboardPanel || !backlog) return;
  dashboardPanel.webview.html = renderDashboardHtml(backlog, {
    nonce: getNonce(),
    cspSource: dashboardPanel.webview.cspSource,
    hasMarkdown: fs.existsSync(path.join(backlog.current.root, "backlog.md")),
  });
}

export function deactivate(): void {
  // Nothing to clean up: all disposables are registered on the context.
}
