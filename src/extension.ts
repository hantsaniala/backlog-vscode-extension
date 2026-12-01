import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import { BacklogNode, BacklogTreeProvider } from "./backlogProvider";
import { renderDashboardHtml } from "./dashboard";
import { BacklogDetailPanel, buildDetailItem, DetailItem, getNonce } from "./detailPanel";
import { findBacklogRoot, loadBacklog, replaceSection, statusCounts, taskByID } from "./parser";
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
let currentRoot: string | null = null;
let dashboardPanel: vscode.WebviewPanel | undefined;

type BacklogItem = Task | Epic | Sprint;

export function activate(extensionContext: vscode.ExtensionContext): void {
  context = extensionContext;

  treeProvider = new BacklogTreeProvider();
  treeView = vscode.window.createTreeView("backlog.tree", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 60);
  statusBar.command = "backlog.tree.focus";
  context.subscriptions.push(statusBar);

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
    vscode.commands.registerCommand("backlog.openDashboard", () => {
      void openDashboard();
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
      new vscode.RelativePattern(folder, ".backlog/**")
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

interface RootFinding {
  root: string;
}

function findWorkspaceBacklogRoot(): RootFinding | null {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  for (const folder of folders) {
    const root = findBacklogRoot(folder.uri.fsPath);
    if (root) return { root };
  }
  return null;
}

async function reload(): Promise<void> {
  const found = findWorkspaceBacklogRoot();
  if (!found) {
    currentRoot = null;
    treeProvider.setBacklog(null);
    treeView.message = NO_BACKLOG_MESSAGE;
    statusBar.hide();
    return;
  }

  try {
    const backlog = loadBacklog(found.root);
    currentRoot = found.root;
    treeProvider.setBacklog(backlog);
    treeView.message = searchMessage();

    const counts = statusCounts(backlog.allTasks);
    statusBar.text = `$(checklist) Backlog — Todo ${counts.todo} · In Progress ${counts["in-progress"]} · Done ${counts.done}`;
    statusBar.tooltip = `Backlog at ${found.root}\nClick to open the Backlog view`;
    statusBar.show();
    renderDashboard();
  } catch (err) {
    treeView.message = `Failed to load .backlog: ${err instanceof Error ? err.message : String(err)}`;
    statusBar.hide();
  }
}

function resolveItem(arg: unknown): BacklogItem | undefined {
  if (typeof arg === "string") {
    const backlog = treeProvider.getBacklog();
    if (!backlog) return undefined;
    return taskByID(backlog.allTasks, backlog.allEpics, arg) ?? findSprint(backlog, arg);
  }
  if (arg && typeof arg === "object") {
    const node = arg as Partial<BacklogNode>;
    if (node.task) return node.task;
    if (node.epic) return node.epic;
    if (node.sprint) return node.sprint;
    const withId = arg as { id?: unknown; kind?: unknown };
    if (typeof withId.id === "string") {
      const backlog = treeProvider.getBacklog();
      if (!backlog) return undefined;
      if (withId.kind === "sprint") {
        return findSprint(backlog, withId.id);
      }
      return taskByID(backlog.allTasks, backlog.allEpics, withId.id);
    }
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
  const backlog = treeProvider.getBacklog();
  if (!backlog) return undefined;
  if (!treeProvider.hasActiveFilter()) return undefined;
  if (treeProvider.visibleTaskCount() > 0) return undefined;
  const text = treeProvider.getFilter().trim();
  return text !== ""
    ? `No tasks match "${text}"`
    : "No tasks match the selected status/priority filters";
}

/** Set the view-header message: filter hint, empty state, or nothing. */
function refreshMessage(): void {
  treeView.message = treeProvider.getBacklog() ? searchMessage() : NO_BACKLOG_MESSAGE;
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
  const backlog = treeProvider.getBacklog();
  if (!backlog) {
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
  const backlog = treeProvider.getBacklog();
  if (!backlog) {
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
  const backlog = treeProvider.getBacklog();
  if (!backlog) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }
  const item = resolveItem(id);
  if (!item) {
    void vscode.window.showInformationMessage(
      "Select a task, epic, or sprint in the Backlog view."
    );
    return;
  }
  const detail: DetailItem = buildDetailItem(item, backlog);
  if (detail.description) {
    // Built-in markdown extension; when it is disabled the panel falls back to renderBody.
    detail.descriptionHtml = await vscode.commands
      .executeCommand<string>("markdown.api.render", detail.description)
      .then(undefined, () => undefined);
  }
  BacklogDetailPanel.createOrShow(context.extensionUri, detail);
}

/** Absolute path of a task's or epic's file, in whichever project (current or external) owns it. */
function sourcePath(backlog: Backlog, item: BacklogItem): string | undefined {
  for (const snap of [backlog.current, ...backlog.externals]) {
    if (snap.tasks.get(item.id) === item) return path.join(snap.root, "tasks", item.filename);
    if (snap.epics.get(item.id) === item) return path.join(snap.root, "epics", item.filename);
  }
  return undefined;
}

/** Write an edited description back: the task's "## Description" section, or an epic's whole body. */
async function saveDescription(arg: { id: string; kind: string; text: string }): Promise<void> {
  const backlog = treeProvider.getBacklog();
  const item = resolveItem(arg);
  const file = backlog && item && arg.kind !== "sprint" ? sourcePath(backlog, item) : undefined;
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
  if (!currentRoot) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }
  const item = resolveItem(arg);
  if (!item) {
    void vscode.window.showInformationMessage(
      "Select a task, epic, or sprint in the Backlog view."
    );
    return;
  }
  const candidates = [
    path.join(currentRoot, "tasks", item.filename),
    path.join(currentRoot, "epics", item.filename),
    path.join(currentRoot, "sprints", item.filename),
  ];
  const file = candidates.find((p) => fs.existsSync(p));
  if (!file) {
    void vscode.window.showWarningMessage(
      `Source file for ${item.id} not found under ${currentRoot}.`
    );
    return;
  }
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  await vscode.window.showTextDocument(doc, {
    preview: true,
    viewColumn: vscode.ViewColumn.Beside,
  });
}

async function openDashboard(): Promise<void> {
  if (!currentRoot) {
    void vscode.window.showInformationMessage(
      "No .backlog folder found in this workspace."
    );
    return;
  }
  if (dashboardPanel) {
    dashboardPanel.reveal();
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
      } else if (message.type === "openMarkdown" && currentRoot) {
        void vscode.window.showTextDocument(vscode.Uri.file(path.join(currentRoot, "backlog.md")));
      }
    },
    null,
    context.subscriptions
  );
  renderDashboard();
}

/** Re-render the open dashboard from the latest parse (called on every reload). */
function renderDashboard(): void {
  const backlog = treeProvider.getBacklog();
  if (!dashboardPanel || !backlog || !currentRoot) return;
  dashboardPanel.webview.html = renderDashboardHtml(backlog, {
    nonce: getNonce(),
    cspSource: dashboardPanel.webview.cspSource,
    hasMarkdown: fs.existsSync(path.join(currentRoot, "backlog.md")),
  });
}

export function deactivate(): void {
  // Nothing to clean up: all disposables are registered on the context.
}
