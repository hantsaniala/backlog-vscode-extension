/**
 * Sidebar grouping: splits a project's tasks into the groups shown for the
 * selected "Group by" mode, and nests child tasks under their parent.
 * No vscode import, so it is testable with bun.
 */

import { extractSection, priorityScore } from "./parser";
import { Backlog, Epic, PRIORITY_LABELS, PRIORITY_ORDER, Sprint, Task } from "./types";

export type GroupBy = "status" | "epic" | "sprint" | "priority" | "assignee";

export const GROUP_BY_LABELS: Record<GroupBy, string> = {
  status: "Status",
  epic: "Epic",
  sprint: "Sprint",
  priority: "Priority",
  assignee: "Assignee",
};

export interface TaskGroup {
  /** Stable key, used for tree item ids so expand/collapse survives reloads. */
  key: string;
  label: string;
  /** Group members, sorted by priority then id. */
  tasks: Task[];
  /** Initial state; VS Code remembers the user's choice afterwards. */
  expanded: boolean;
  description?: string;
  /** Status group: a status, "closed" (done + cancelled) or "other". */
  status?: string;
  priority?: string;
  epic?: Epic;
  sprint?: Sprint;
  /** "No epic" / "No sprint" / "Unassigned" bucket. */
  none?: boolean;
  /** Epic groups: subtask-aware completion, null when it has no tasks. */
  progress?: number | null;
}

const KNOWN_STATUSES = ["in-progress", "review", "todo", "on-hold", "done", "cancelled"];

const byPriority = (a: Task, b: Task) =>
  priorityScore(a.priority) - priorityScore(b.priority) || a.id.localeCompare(b.id);

/** Where a sprint sits relative to today: 0 current, 1 upcoming or undated, 2 past. */
export function sprintPhase(sprint: Sprint, today: string): 0 | 1 | 2 {
  if (sprint.end && sprint.end < today) return 2;
  if (sprint.start && sprint.start <= today && (!sprint.end || sprint.end >= today)) return 0;
  return 1;
}

export function groupTasks(
  backlog: Backlog,
  by: GroupBy,
  today = new Date().toISOString().slice(0, 10)
): TaskGroup[] {
  const all = [...backlog.allTasks].sort(byPriority);
  const pick = (pred: (t: Task) => boolean) => all.filter(pred);
  const nonEmpty = (groups: TaskGroup[]) => groups.filter((g) => g.tasks.length > 0);

  switch (by) {
    case "status": {
      // Active work first and open; finished work folded into one closed group.
      const g = (key: string, label: string, statuses: string[], expanded: boolean): TaskGroup => ({
        key,
        label,
        status: key,
        tasks: pick((t) => statuses.includes(t.status)),
        expanded,
      });
      return nonEmpty([
        g("in-progress", "In Progress", ["in-progress"], true),
        g("review", "Review", ["review"], true),
        g("todo", "Todo", ["todo"], false),
        g("on-hold", "On Hold", ["on-hold"], false),
        g("closed", "Closed", ["done", "cancelled"], false),
        // Values outside the known set (e.g. "planned") would otherwise vanish.
        { key: "other", label: "Other status", status: "other", tasks: pick((t) => !KNOWN_STATUSES.includes(t.status)), expanded: false },
      ]);
    }

    case "priority":
      return nonEmpty([
        ...PRIORITY_ORDER.map((p) => ({
          key: p,
          label: PRIORITY_LABELS[p],
          priority: p,
          tasks: pick((t) => t.priority === p),
          expanded: p === "critical" || p === "high",
        })),
        { key: "other", label: "Other priority", tasks: pick((t) => !PRIORITY_ORDER.includes(t.priority)), expanded: false },
      ]);

    case "assignee": {
      const names = [...new Set(all.map((t) => t.assignee).filter((a): a is string => !!a))].sort();
      return nonEmpty([
        ...names.map((name) => ({
          key: `@${name}`,
          label: `@${name}`,
          tasks: pick((t) => t.assignee === name),
          expanded: false,
        })),
        { key: "none", label: "Unassigned", none: true, tasks: pick((t) => !t.assignee), expanded: false },
      ]);
    }

    case "epic": {
      const epics = [...backlog.allEpics.values()].sort((a, b) => a.id.localeCompare(b.id));
      const groups: TaskGroup[] = epics.map((epic) => {
        const tasks = pick((t) => t.epic === epic.id);
        const progress = epicProgress(epic, backlog.allTasks);
        return {
          key: epic.id,
          label: epic.name || epic.id,
          description: `${epic.id} · ${progress === null ? "no tasks" : progressText(progress)}`,
          epic,
          progress,
          tasks,
          expanded: epic.status === "in-progress",
        };
      });
      const ids = new Set(epics.map((e) => e.id));
      return [
        ...groups, // empty epics stay visible: they are items of their own
        ...nonEmpty([{ key: "none", label: "No epic", none: true, tasks: pick((t) => !t.epic || !ids.has(t.epic)), expanded: false }]),
      ];
    }

    case "sprint": {
      const sprints = [...backlog.current.sprints].sort(
        (a, b) => sprintPhase(a, today) - sprintPhase(b, today) || (a.start ?? "").localeCompare(b.start ?? "") || a.id.localeCompare(b.id)
      );
      const inSprint = (t: Task, sp: Sprint) => t.sprint === sp.id || t.sprint === sp.name;
      const groups: TaskGroup[] = sprints.map((sprint) => {
        const tasks = pick((t) => inSprint(t, sprint));
        const pts = (list: Task[]) => list.reduce((n, t) => n + (t.story_points ?? 0), 0);
        const phase = sprintPhase(sprint, today);
        return {
          key: sprint.id,
          label: sprint.name || sprint.id,
          description: [
            sprint.id,
            `${pts(tasks.filter((t) => t.status === "done"))}/${pts(tasks)} pts`,
            phase === 0 ? "current" : phase === 2 ? "past" : null,
          ]
            .filter(Boolean)
            .join(" · "),
          sprint,
          tasks,
          expanded: phase === 0,
        };
      });
      return [
        ...groups,
        ...nonEmpty([{ key: "none", label: "No sprint", none: true, tasks: pick((t) => !sprints.some((sp) => inSprint(t, sp))), expanded: false }]),
      ];
    }
  }
}

/**
 * Nest tasks under their parent when both are in the list. The parent comes
 * from `parent:` or from another task's `children:`. Parent cycles stay flat.
 */
export function nestTasks(tasks: Task[]): { roots: Task[]; children: Map<string, Task[]> } {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const parentOf = new Map<string, string>();
  for (const t of tasks) {
    if (t.parent && byId.has(t.parent) && t.parent !== t.id) parentOf.set(t.id, t.parent);
  }
  for (const p of tasks) {
    for (const c of p.children) if (byId.has(c) && c !== p.id && !parentOf.has(c)) parentOf.set(c, p.id);
  }
  // Break cycles: a task whose ancestor chain comes back to itself becomes a root.
  for (const id of [...parentOf.keys()]) {
    const seen = new Set([id]);
    for (let p = parentOf.get(id); p !== undefined; p = parentOf.get(p)) {
      if (seen.has(p)) {
        parentOf.delete(id);
        break;
      }
      seen.add(p);
    }
  }
  const children = new Map<string, Task[]>();
  const roots: Task[] = [];
  for (const t of tasks) {
    const p = parentOf.get(t.id);
    if (p === undefined) roots.push(t);
    else children.set(p, [...(children.get(p) ?? []), t]);
  }
  return { roots, children };
}

/** A task's subtasks across the whole project: `children:` plus tasks naming it as `parent:`. */
export function childrenOf(task: Task, all: Task[]): Task[] {
  return all.filter((t) => t.id !== task.id && (t.parent === task.id || task.children.includes(t.id)));
}

/** Ticked and total `- [ ]` checkboxes in a task's acceptance criteria. */
export function criteriaCount(task: Task): { done: number; total: number } {
  const lines = extractSection(task.body, "## Acceptance Criteria").split("\n");
  const boxes = lines.filter((l) => /^\s*[-*+]\s+\[[ xX]\]/.test(l));
  return { done: boxes.filter((l) => /\[[xX]\]/.test(l)).length, total: boxes.length };
}

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

/**
 * Completion from 0 to 1 that counts how far each subtask is: done is 1,
 * a task with subtasks averages them (recursively, cancelled ones left out),
 * otherwise it is the share of ticked acceptance criteria. Null when there is
 * nothing to measure (no subtasks and no criteria, or only cancelled ones).
 */
export function taskProgress(task: Task, all: Task[], seen: Set<string> = new Set()): number | null {
  if (task.status === "done") return 1;
  if (seen.has(task.id)) return null; // parent cycle
  const kids = childrenOf(task, all).filter((t) => t.status !== "cancelled");
  if (kids.length) return average(kids.map((k) => taskProgress(k, all, new Set([...seen, task.id])) ?? 0));
  const { done, total } = criteriaCount(task);
  return total ? done / total : null;
}

/**
 * An epic's completion: the subtask-aware progress of its top-level,
 * non-cancelled tasks. Subtasks already count through their parent.
 */
export function epicProgress(epic: Epic, all: Task[]): number | null {
  const { roots } = nestTasks(epic.children.filter((t) => t.status !== "cancelled"));
  return roots.length ? average(roots.map((t) => taskProgress(t, all) ?? 0)) : null;
}

/** Exact percentage for tree rows, e.g. "75%"; the ring icon shows it visually. */
export function progressText(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/**
 * Ring step from 0 to 8 (eighths). 0 and 8 are kept for exactly 0% and 100%,
 * so started work never looks empty and nearly-done work never looks finished.
 */
export function ringStep(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 8;
  return Math.min(7, Math.max(1, Math.round(value * 8)));
}

/** 16×16 progress ring icon: a faint track with an arc filled clockwise from the top. */
export function progressRingSvg(step: number, color: string): string {
  const arc = step
    ? `<circle cx="8" cy="8" r="5.5" fill="none" stroke="${color}" stroke-width="2.5" pathLength="100" stroke-dasharray="${(step / 8) * 100} 100" transform="rotate(-90 8 8)"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" fill="none" stroke="${color}" stroke-opacity="0.3" stroke-width="2.5"/>${arc}</svg>`;
}
