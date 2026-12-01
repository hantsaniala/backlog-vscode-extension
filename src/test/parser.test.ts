import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractSection,
  extractSummary,
  filterTasks,
  findBacklogRoot,
  findBacklogRoots,
  loadBacklog,
  loadProject,
  parseTask,
  priorityScore,
  replaceSection,
  splitFrontmatter,
  statusCounts,
  statusScore,
  taskPassesStateFilter,
  tasksBySprint,
  tasksByStatus,
  validStoryPoints,
} from "../parser";
import { escapeHtml, linkIds, renderDashboardHtml, renderMarkdown } from "../dashboard";
import { labelOf, STATUS_LABELS } from "../types";
import { criteriaCount, epicProgress, groupTasks, nestTasks, progressRingSvg, progressText, ringStep, taskProgress } from "../grouping";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "fixtures", "sample-backlog");
const BACKLOG_ROOT = path.join(FIXTURE, ".backlog");

function taskFile(name: string): string {
  return path.join(BACKLOG_ROOT, "tasks", name);
}

describe("frontmatter splitting", () => {
  test("splits YAML frontmatter from body", () => {
    const content = fs.readFileSync(taskFile("FE-TASK-001.md"), "utf8");
    const split = splitFrontmatter(content);
    expect(split).not.toBeNull();
    expect(split!.frontmatter).toContain('id: "FE-TASK-001"');
    expect(split!.body).toContain("## Summary");
  });

  test("returns null when frontmatter is missing", () => {
    expect(splitFrontmatter("# no frontmatter here")).toBeNull();
    expect(splitFrontmatter("---\nonly one separator")).toBeNull();
  });
});

describe("parseTask", () => {
  test("parses all fields of a task", () => {
    const task = parseTask(taskFile("FE-TASK-001.md"), "FE");
    expect(task.id).toBe("FE-TASK-001");
    expect(task.type).toBe("task");
    expect(task.status).toBe("done");
    expect(task.priority).toBe("high");
    expect(task.severity).toBeNull();
    expect(task.labels).toEqual(["neovim", "plugin", "lazyvim"]);
    expect(task.components).toEqual(["neovim-plugin", "tui"]);
    expect(task.story_points).toBe(5);
    expect(task.related_to).toEqual(["FE-TASK-002"]);
    expect(task.created).toBe("2026-06-12");
    expect(task.filename).toBe("FE-TASK-001.md");
    expect(task.projectID).toBe("FE");
  });

  test("extracts summary and description from the body", () => {
    const task = parseTask(taskFile("FE-TASK-001.md"), "FE");
    expect(task.summary).toBe(
      "Create backlog.nvim Neovim plugin for LazyVim integration"
    );
    expect(task.description).toContain("floating terminal window");
    expect(task.description).toContain("--path flag");
  });

  test("parses bug severity and optional-field defaults", () => {
    const task = parseTask(taskFile("FE-BUG-001.md"), "FE");
    expect(task.type).toBe("bug");
    expect(task.severity).toBe("major");
    expect(task.assignee).toBe("hantsaniala");
    expect(task.depends_on).toEqual(["FE-TASK-004"]);
    expect(task.sprint).toBe("FE-SPRINT-001");
    expect(task.children).toEqual([]);
  });

  test("applies defaults for missing frontmatter fields", () => {
    const task = parseTask(taskFile("FE-TASK-005.md"), "FE");
    // FE-TASK-005 omits severity/assignee/etc. entirely
    expect(task.severity).toBeNull();
    expect(task.labels).toEqual(["vim", "keybindings", "navigation"]);
    expect(task.depends_on).toEqual([]);
    expect(task.related_to).toEqual([]);
  });

  test("throws for files without frontmatter", () => {
    expect(() => parseTask(taskFile("FE-TASK-001.md").replace("FE-TASK-001", "nope"), "FE")).toThrow();
  });
});

describe("summary extraction (mirrors Go logic)", () => {
  test("takes the first line under ## Summary", () => {
    const body = "## Summary\nFirst summary line\n## Description\nbody here";
    expect(extractSummary(body)).toBe("First summary line");
  });
  test("falls back to the first non-header line", () => {
    expect(extractSummary("plain text first\n## More")).toBe("plain text first");
  });
  test("extracts a section between headers", () => {
    const body = "## Description\nline one\nline two\n## Acceptance Criteria\n- [ ] x";
    expect(extractSection(body, "## Description")).toBe("line one\nline two");
    expect(extractSection(body, "## Acceptance Criteria")).toBe("- [ ] x");
  });
});

describe("loadProject / loadBacklog", () => {
  test("loads tasks, epics, and sprints from the fixture", () => {
    const snap = loadProject(BACKLOG_ROOT);
    expect(snap.config.project_id).toBe("FE");
    expect(snap.config.name).toBe("Frontend Application");
    expect(snap.tasks.size).toBe(10);
    expect(snap.epics.has("FE-EPIC-001")).toBe(true);
    expect(snap.sprints).toHaveLength(1);
  });

  test("aggregates tasks sorted by id and links epic children", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    expect(backlog.allTasks.map((t) => t.id)).toEqual(
      [...backlog.allTasks.map((t) => t.id)].sort()
    );
    const epic = backlog.allEpics.get("FE-EPIC-001")!;
    // Only tasks referencing the epic via the `epic` field are linked.
    expect(epic.children.map((c) => c.id)).toEqual(["FE-STORY-001"]);
  });

  test("computes status counts matching the dashboard", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    const counts = statusCounts(backlog.allTasks);
    expect(counts.todo).toBe(5);
    expect(counts["in-progress"]).toBe(2);
    expect(counts.done).toBe(3);
    expect(counts.review).toBe(0);
    expect(counts["on-hold"]).toBe(0);
    expect(counts.cancelled).toBe(0);
  });

  test("groups tasks by status and sprint", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    const todo = tasksByStatus(backlog.allTasks, "todo");
    expect(todo.map((t) => t.id)).toContain("FE-STORY-001");
    // Higher priority sorts first within a status
    expect(todo[0].priority).toBe("high");

    const sprintTasks = tasksBySprint(backlog.allTasks, "FE-SPRINT-001");
    expect(sprintTasks.map((t) => t.id).sort()).toEqual(["FE-BUG-001", "FE-STORY-001"]);
  });
});

describe("failure handling", () => {
  test("unparseable task files are skipped, not fatal", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-test-"));
    const root = path.join(tmp, ".backlog");
    fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "project.md"),
      '---\nproject_id: "T"\nname: "Test"\nexternal_projects: {}\n---\n'
    );
    fs.writeFileSync(path.join(root, "tasks", "T-TASK-001.md"), "# no frontmatter");
    fs.writeFileSync(
      path.join(root, "tasks", "T-TASK-002.md"),
      '---\nid: "T-TASK-002"\ntype: "task"\nstatus: "todo"\n---\n## Summary\nValid task\n'
    );
    try {
      const snap = loadProject(root);
      expect(snap.tasks.size).toBe(1);
      expect(snap.tasks.has("T-TASK-002")).toBe(true);
      expect(snap.tasks.has("T-TASK-001")).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("missing project.md makes loadBacklog throw", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-test-"));
    fs.mkdirSync(path.join(tmp, ".backlog", "tasks"), { recursive: true });
    try {
      expect(() => loadBacklog(path.join(tmp, ".backlog"))).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("findBacklogRoot", () => {
  test("finds .backlog in the fixture directory", () => {
    expect(findBacklogRoot(FIXTURE)).toBe(BACKLOG_ROOT);
    // Also finds it from a nested subdirectory (walk-up).
    expect(findBacklogRoot(path.join(FIXTURE, ".backlog", "tasks"))).toBe(BACKLOG_ROOT);
  });

  test("returns null when no .backlog exists", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-test-"));
    try {
      expect(findBacklogRoot(tmp)).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("task filtering (tree search)", () => {
  test("matches by id, summary, or label, case-insensitively", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    expect(filterTasks(backlog.allTasks, "FE-BUG").map((t) => t.id)).toEqual([
      "FE-BUG-001",
    ]);
    expect(filterTasks(backlog.allTasks, "vim motion").map((t) => t.id)).toEqual([
      "FE-TASK-005",
    ]);
    const byLabel = filterTasks(backlog.allTasks, "neovim").map((t) => t.id);
    expect(byLabel).toContain("FE-TASK-001"); // label "neovim"
    expect(byLabel).toContain("FE-TASK-002"); // label "neovim-integration"
    expect(filterTasks(backlog.allTasks, "VIM").length).toBeGreaterThan(0);
  });

  test("empty or whitespace filter matches everything", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    expect(filterTasks(backlog.allTasks, "")).toHaveLength(backlog.allTasks.length);
    expect(filterTasks(backlog.allTasks, "   ")).toHaveLength(backlog.allTasks.length);
  });

  test("no match returns an empty list", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    expect(filterTasks(backlog.allTasks, "zzz-nonexistent")).toEqual([]);
  });
});

describe("state filtering (status/priority)", () => {
  test("empty constraints match everything", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    expect(backlog.allTasks.every((t) => taskPassesStateFilter(t, [], []))).toBe(true);
  });

  test("filters by status", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    const todo = backlog.allTasks.filter((t) => taskPassesStateFilter(t, ["todo"], []));
    expect(todo).toHaveLength(5);
    expect(todo.every((t) => t.status === "todo")).toBe(true);
  });

  test("filters by priority", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    const high = backlog.allTasks.filter((t) => taskPassesStateFilter(t, [], ["high"]));
    expect(high).toHaveLength(4);
    expect(high.every((t) => t.priority === "high")).toBe(true);
  });

  test("combines status and priority", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    const result = backlog.allTasks
      .filter((t) => taskPassesStateFilter(t, ["todo"], ["high"]))
      .map((t) => t.id)
      .sort();
    expect(result).toEqual(["FE-STORY-001", "FE-TASK-005"]);
  });
});

describe("external projects", () => {
  function writeProject(root: string, projectID: string, taskId: string): void {
    const backlog = path.join(root, ".backlog");
    fs.mkdirSync(path.join(backlog, "tasks"), { recursive: true });
    fs.writeFileSync(
      path.join(backlog, "project.md"),
      `---\nproject_id: "${projectID}"\nname: "${projectID} project"\nexternal_projects: {}\n---\n`
    );
    fs.writeFileSync(
      path.join(backlog, "tasks", `${taskId}.md`),
      `---\nid: "${taskId}"\ntype: "task"\nstatus: "todo"\n---\n## Summary\n${taskId}\n`
    );
  }

  test("loads external projects and dedups repeated references", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-ext-"));
    try {
      const a = path.join(tmp, "projA");
      const b = path.join(tmp, "projB");
      writeProject(a, "A", "A-TASK-001");
      writeProject(b, "B", "B-TASK-001");
      // projA references projB three times (once with a mismatched prefix);
      // the duplicate paths must be loaded once, the mismatch skipped.
      fs.writeFileSync(
        path.join(a, ".backlog", "project.md"),
        `---\nproject_id: "A"\nname: "A"\nexternal_projects:\n  B: "../projB/.backlog"\n  B2: "../projB/.backlog"\n  X: "../projB/.backlog"\n---\n`
      );
      const backlog = loadBacklog(path.join(a, ".backlog"));
      expect(backlog.externals).toHaveLength(1);
      expect(backlog.externals[0].config.project_id).toBe("B");
      expect(backlog.allTasks.map((t) => t.id)).toEqual([
        "A-TASK-001",
        "B-TASK-001",
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reads the legacy project.md format without rewriting it", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-ext-"));
    try {
      const app = path.join(tmp, "app", ".backlog");
      const be = path.join(tmp, "backend", ".backlog");
      fs.mkdirSync(path.join(app, "tasks"), { recursive: true });
      fs.mkdirSync(path.join(be, "tasks"), { recursive: true });
      const legacy = `---\nid: "hoento-app"\nname: "App"\nexternal_projects:\n  backend:\n    repo: "github.com/x/backend"\n    backlog: "../backend/.backlog/"\n---\nbody\n`;
      fs.writeFileSync(path.join(app, "project.md"), legacy);
      for (const id of ["APP-TASK-001", "APP-TASK-002", "HOE-TASK-001"]) {
        fs.writeFileSync(
          path.join(app, "tasks", `${id}.md`),
          `---\nid: "${id}"\nstatus: "todo"\n---\n`
        );
      }
      fs.writeFileSync(path.join(be, "project.md"), `---\nid: "hoento-backend"\nname: "BE"\n---\n`);
      fs.writeFileSync(
        path.join(be, "tasks", "BE-TASK-001.md"),
        `---\nid: "BE-TASK-001"\nstatus: "todo"\n---\n`
      );

      const backlog = loadBacklog(app);
      expect(backlog.current.config).toEqual({
        project_id: "APP",
        name: "App",
        external_projects: { BE: "../backend/.backlog" },
      });
      expect(backlog.externals.map((s) => s.config.project_id)).toEqual(["BE"]);
      expect(backlog.allTasks.map((t) => t.id)).toContain("BE-TASK-001");
      // Display only: the extension never writes to .backlog.
      expect(fs.readFileSync(path.join(app, "project.md"), "utf8")).toBe(legacy);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("skips externals pointing back at the current project", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-ext-"));
    try {
      const a = path.join(tmp, "projA");
      writeProject(a, "A", "A-TASK-001");
      fs.writeFileSync(
        path.join(a, ".backlog", "project.md"),
        `---\nproject_id: "A"\nname: "A"\nexternal_projects:\n  A: "../projA/.backlog"\n---\n`
      );
      const backlog = loadBacklog(path.join(a, ".backlog"));
      expect(backlog.externals).toHaveLength(0);
      expect(backlog.allTasks.map((t) => t.id)).toEqual(["A-TASK-001"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("scores and validation", () => {
  test("status and priority ordering", () => {
    expect(statusScore("todo")).toBeLessThan(statusScore("in-progress"));
    expect(statusScore("done")).toBeLessThan(statusScore("cancelled"));
    expect(priorityScore("critical")).toBeLessThan(priorityScore("low"));
  });
  test("fibonacci story points", () => {
    expect(validStoryPoints(5)).toBe(true);
    expect(validStoryPoints(4)).toBe(false);
  });
});

describe("dashboard", () => {
  test("renders totals, bars and progress from the parsed backlog", () => {
    const html = renderDashboardHtml(loadBacklog(BACKLOG_ROOT), {
      nonce: "N",
      cspSource: "csp",
      hasMarkdown: true,
    });
    expect(html).toContain('<span class="stat-num">10</span><span class="muted">Tasks</span>');
    expect(html).toContain('<span class="stat-num">3</span><span class="muted">Done</span>');
    expect(html).toContain('data-id="FE-SPRINT-001"');
    expect(html).toContain('data-id="FE-EPIC-001"');
    expect(html).toContain('id="open-md"');
    expect(html).toContain("nonce-N");
  });

  test("escapes task data and hides the markdown button without backlog.md", () => {
    const backlog = loadBacklog(BACKLOG_ROOT);
    backlog.current.config.name = "<script>x</script>";
    const html = renderDashboardHtml(backlog, { nonce: "N", cspSource: "csp", hasMarkdown: false });
    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toContain('id="open-md"');
  });
});

describe("replaceSection (description editing)", () => {
  const file = `---\nid: "T-1"\nstatus: "todo"\n---\n## Summary\nSum\n## Description\nold\n- a\n## Acceptance Criteria\n- [ ] x\n`;

  test("replaces only the section, keeping frontmatter and other sections", () => {
    const out = replaceSection(file, "## Description", "new **bold**\n\n- b\n");
    expect(out).toBe(
      `---\nid: "T-1"\nstatus: "todo"\n---\n## Summary\nSum\n## Description\nnew **bold**\n\n- b\n## Acceptance Criteria\n- [ ] x\n`
    );
    expect(extractSection(splitFrontmatter(out)!.body, "## Description")).toBe("new **bold**\n\n- b");
  });

  test("handles a last section, a missing section, and the whole body", () => {
    const last = `---\nid: "T-1"\n---\n## Description\nold\n`;
    expect(replaceSection(last, "## Description", "new")).toBe(`---\nid: "T-1"\n---\n## Description\nnew\n`);
    const none = `---\nid: "T-1"\n---\n## Summary\nSum\n`;
    expect(replaceSection(none, "## Description", "new")).toBe(`---\nid: "T-1"\n---\n## Summary\nSum\n## Description\nnew\n`);
    expect(replaceSection(none, null, "# Epic\nbody")).toBe(`---\nid: "T-1"\n---\n# Epic\nbody\n`);
    expect(() => replaceSection("no frontmatter", "## Description", "x")).toThrow();
  });
});

describe("demo backlog", () => {
  const demo = loadBacklog(path.join(here, "..", "..", "demo", "app", ".backlog"));
  const tasks = demo.allTasks;

  test("covers every status, type, priority, severity and story-point value", () => {
    const has = (pick: (t: (typeof tasks)[number]) => unknown) => new Set(tasks.map(pick));
    for (const s of ["todo", "in-progress", "review", "on-hold", "done", "cancelled"]) expect(has((t) => t.status)).toContain(s);
    for (const tp of ["task", "bug", "story", "spike", "chore"]) expect(has((t) => t.type)).toContain(tp);
    for (const p of ["critical", "high", "medium", "low"]) expect(has((t) => t.priority)).toContain(p);
    for (const sv of ["blocker", "critical", "major", "minor", "trivial"]) expect(has((t) => t.severity)).toContain(sv);
    for (const sp of [1, 2, 3, 5, 8, 13, null]) expect(has((t) => t.story_points)).toContain(sp);
  });

  test("loads the legacy-format external project and its cross-project links", () => {
    expect(demo.externals.map((s) => s.config.project_id)).toEqual(["BE"]);
    expect(tasks.find((t) => t.id === "DEMO-TASK-002")?.depends_on).toEqual(["BE-TASK-001"]);
    expect(tasks.map((t) => t.id)).toContain("BE-TASK-001");
    expect(demo.allEpics.get("DEMO-EPIC-003")?.children).toEqual([]);
    expect(demo.current.sprints).toHaveLength(3);
  });
});

describe("findBacklogRoots (workspace discovery)", () => {
  test("finds every nested .backlog and skips hidden, dependency and too-deep folders", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-roots-"));
    try {
      const dirs = [
        ".backlog/tasks/.backlog", // inside a backlog: not searched
        "apps/web/.backlog",
        "services/api/.backlog",
        "node_modules/pkg/.backlog",
        ".git/.backlog",
        "a/b/c/d/e/.backlog", // deeper than the default limit
      ];
      for (const d of dirs) fs.mkdirSync(path.join(tmp, d), { recursive: true });
      expect(findBacklogRoots(tmp).map((r) => path.relative(tmp, r))).toEqual([
        ".backlog",
        path.join("apps", "web", ".backlog"),
        path.join("services", "api", ".backlog"),
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("finds both demo projects from the demo folder", () => {
    const demoDir = path.join(here, "..", "..", "demo");
    expect(findBacklogRoots(demoDir).map((r) => path.relative(demoDir, r))).toEqual([
      path.join("app", ".backlog"),
      path.join("backend", ".backlog"),
    ]);
  });
});

describe("values outside the known set", () => {
  test("labelOf shows unknown values as written instead of undefined", () => {
    expect(labelOf(STATUS_LABELS, "in-progress")).toBe("In Progress");
    expect(labelOf(STATUS_LABELS, "planned")).toBe("planned");
    expect(labelOf(STATUS_LABELS, undefined)).toBe("—");
  });

  test("escapeHtml accepts non-string frontmatter values", () => {
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(123)).toBe("123");
    expect(escapeHtml("<b>")).toBe("&lt;b&gt;");
  });
});

describe("renderMarkdown (GitHub-flavored)", () => {
  test("renders task lists, tables, strikethrough and autolinks", () => {
    const html = renderMarkdown(
      "- [x] done\n- [ ] open\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n~~old~~ https://example.com"
    );
    expect(html).toContain('<input checked="" disabled="" type="checkbox">');
    expect(html).toContain('<input disabled="" type="checkbox">');
    expect(html).toContain("<table>");
    expect(html).toContain("<del>old</del>");
    expect(html).toContain('<a href="https://example.com">https://example.com</a>');
  });
});

describe("sidebar grouping", () => {
  const demo = loadBacklog(path.join(here, "..", "..", "demo", "app", ".backlog"));
  const TODAY = "2026-12-01";
  const summary = (by: Parameters<typeof groupTasks>[1]) =>
    groupTasks(demo, by, TODAY).map((g) => `${g.label}:${g.tasks.length}${g.expanded ? "+" : ""}`);

  test("status: active groups first and open, done + cancelled folded into Closed", () => {
    expect(summary("status")).toEqual(["In Progress:3+", "Review:2+", "Todo:6", "On Hold:2", "Closed:5"]);
  });

  test("sprint: current sprint first and open, past last, then the unplanned bucket", () => {
    const groups = groupTasks(demo, "sprint", TODAY);
    expect(groups.map((g) => g.label)).toEqual(["Sprint 2", "Sprint 3 (planning)", "Sprint 1", "No sprint"]);
    expect(groups[0].expanded).toBe(true);
    expect(groups[0].description).toBe("DEMO-SPRINT-002 · 0/24 pts · current");
    expect(groups[2].description).toBe("DEMO-SPRINT-001 · 7/7 pts · past");
  });

  test("epic: name as label, id and progress as description, empty epics kept", () => {
    const groups = groupTasks(demo, "epic", TODAY);
    expect(groups.map((g) => [g.label, g.description])).toEqual([
      ["Frictionless checkout", "DEMO-EPIC-001 · 38%"],
      ["Product discovery", "DEMO-EPIC-002 · 50%"],
      ["Loyalty program", "DEMO-EPIC-003 · no tasks"],
      ["No epic", undefined],
    ]);
  });

  test("priority and assignee groups, unassigned last", () => {
    expect(summary("priority")).toEqual(["Critical:2+", "High:5+", "Medium:8", "Low:3"]);
    const assignees = groupTasks(demo, "assignee", TODAY).map((g) => g.label);
    expect(assignees[0]).toBe("@alice");
    expect(assignees.at(-1)).toBe("Unassigned");
  });

  test("unknown statuses get their own group instead of disappearing", () => {
    const odd = { ...demo, allTasks: [...demo.allTasks, { ...demo.allTasks[0], id: "X-1", status: "planned" as never }] };
    expect(groupTasks(odd, "status", TODAY).at(-1)).toMatchObject({ label: "Other status", tasks: [{ id: "X-1" }] });
  });

  test("nests children under their parent in the same list and reports progress", () => {
    const story = demo.allTasks.find((t) => t.id === "DEMO-STORY-001")!;
    const kids = demo.allTasks.filter((t) => t.parent === story.id);
    const { roots, children } = nestTasks([story, ...kids]);
    expect(roots.map((t) => t.id)).toEqual(["DEMO-STORY-001"]);
    expect(children.get(story.id)!.map((t) => t.id).sort()).toEqual(["DEMO-TASK-002", "DEMO-TASK-003"]);
  });

  test("parent cycles stay flat instead of hiding both tasks", () => {
    const base = demo.allTasks[0];
    const a = { ...base, id: "A", parent: "B", children: [] };
    const b = { ...base, id: "B", parent: "A", children: [] };
    expect(nestTasks([a, b]).roots.length).toBeGreaterThan(0);
  });
});

describe("linkIds (clickable ids in descriptions)", () => {
  const ids = new Set(["T-1", "T-12", "EPIC-1", "SELF-1"]);
  const btn = (id: string) => `<button class="rel" data-id="${id}">${id}</button>`;

  test("links known ids in text and inline code, not inside longer ids", () => {
    const html = linkIds(renderMarkdown("See T-1, `T-12` and T-123 or XT-1."), ids);
    expect(html).toContain(`See ${btn("T-1")}, <code>${btn("T-12")}</code> and T-123 or XT-1.`);
  });

  test("leaves code blocks, link text, attributes and the item itself alone", () => {
    const html = renderMarkdown("SELF-1 [T-1](https://x/T-1)\n\n```\nT-1\n```\nEPIC-1");
    const out = linkIds(html, ids, "SELF-1");
    expect(out).toContain('<a href="https://x/T-1">T-1</a>');
    expect(out).toContain("<pre><code>T-1\n</code></pre>");
    expect(out).toContain(btn("EPIC-1"));
    expect(out).not.toContain(btn("SELF-1"));
  });
});

describe("subtask-aware progress", () => {
  const demo = loadBacklog(path.join(here, "..", "..", "demo", "app", ".backlog"));
  const all = demo.allTasks;
  const byId = (id: string) => all.find((t) => t.id === id)!;

  test("a leaf task is measured by its ticked acceptance criteria", () => {
    expect(criteriaCount(byId("DEMO-TASK-002"))).toEqual({ done: 1, total: 2 });
    expect(taskProgress(byId("DEMO-TASK-002"), all)).toBe(0.5);
    expect(taskProgress(byId("DEMO-TASK-003"), all)).toBe(1); // in review, all criteria ticked
    expect(taskProgress(byId("DEMO-TASK-006"), all)).toBeNull(); // nothing to measure
  });

  test("a parent averages its subtasks' own progress, not just done ones", () => {
    // DEMO-STORY-001: TASK-002 at 50% and TASK-003 at 100%, neither is done yet.
    expect(taskProgress(byId("DEMO-STORY-001"), all)).toBe(0.75);
    expect(progressText(0.75)).toBe("75%");
    expect([0, 0.01, 0.5, 0.75, 0.99, 1].map(ringStep)).toEqual([0, 1, 4, 6, 7, 8]);
    expect(progressRingSvg(0, "#fff")).not.toContain("stroke-dasharray");
    expect(progressRingSvg(4, "#fff")).toContain('stroke-dasharray="50 100"');
  });

  test("done counts fully, cancelled tasks are left out, cycles terminate", () => {
    const base = byId("DEMO-TASK-006");
    const kid = (id: string, status: string, parent = "P") => ({ ...base, id, status: status as never, parent, children: [] });
    const parent = { ...base, id: "P", children: [] };
    const list = [parent, kid("A", "done"), kid("B", "cancelled"), kid("C", "todo")];
    expect(taskProgress(parent, list)).toBe(0.5);
    const x = { ...base, id: "X", parent: "Y", children: [] };
    const y = { ...base, id: "Y", parent: "X", children: [] };
    expect(() => taskProgress(x, [x, y])).not.toThrow();
  });

  test("an epic averages its top-level non-cancelled tasks", () => {
    // BUG-002 at 0% and STORY-001 at 75%; the story's own subtasks are not counted twice.
    expect(epicProgress(demo.allEpics.get("DEMO-EPIC-001")!, all)).toBe(0.375);
    // TASK-004 done, STORY-002 at 0%, the cancelled TASK-005 left out.
    expect(epicProgress(demo.allEpics.get("DEMO-EPIC-002")!, all)).toBe(0.5);
    expect(epicProgress(demo.allEpics.get("DEMO-EPIC-003")!, all)).toBeNull();
  });
});
