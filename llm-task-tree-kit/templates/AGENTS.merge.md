
<!-- llm-task-tree:begin -->
## Task Graph (llm-task-tree)

This project uses **`task-tree.md`** at the repository root as shared task state for agents.

**Prefer the `task_tree_*` MCP tools when they are available**

Registered for Codex via `[mcp_servers.task_tree]` in `~/.codex/config.toml`, and for Cursor via the committed `.cursor/mcp.json` (which points at `llm-task-tree/mcp-server.mjs`). When the tools are present, use them instead of hand-editing markdown:

- Read focus with `task_tree_focus`; read one node with `task_tree_node`.
- In multi-Agent work, create/read an execution scope with `task_tree_scope`. Priority is latest user request > this Agent's scope > global `GraphState.Next`. Only scoped target nodes are execution targets and only scoped writable nodes may be changed; global Current/Next remains the human project view.
- Write with `task_tree_write` (field-level). It backs up, enforces the compact gate, and refuses `GraphState.Current/Next/NextPlan` — so focus stays the user's call.
- Scoped Agents must pass `scopeId` (or use the injected `TASK_TREE_EXECUTION_SCOPE`) and may not overwrite whole-tree Markdown. Node patches are serialized on the server against the latest tree, so concurrent writes to different authorized nodes are preserved.
- After a tree write, name the changed node and field in one line. A full `旧值 → 新值` ledger is only needed when the user asks for an audit; do not spend turns on receipts.
- `task_tree_chain` advances one chain step; `task_tree_flow_status` reports flow drift; `task_tree_check_compact` runs the gate; `task_tree_layout` re-arranges the canvas; `task_tree_knowledge` searches the local index.
- When the user wants to *work with* the graph, `task_tree_open` embeds the real UI in the chat (MCP Apps widget): dragging, editing, flow view, knowledge panel. When they only want a look, `task_tree_render` returns a picture. Both are for the user's eyes — read data with the other tools.
- `task_tree_server open` pops the UI on the user's desktop; use it when the host cannot render widgets.
- If a tool call fails, fall back to the file rules below and say so.

**Compact current-state rule**

`task-tree.md` is the current working graph, not an append-only history log. History lives in `versions/`.

- Before retaining a statement, apply the Core-State deletion test: if removing it cannot change the next action, method, live constraint, unresolved risk, or completion test, move it to evidence/another tree or drop it. Load `task-tree-core-state` when the tree is noisy or exceeds its total-size gate.
- Before acting, read ROOT and the active stage's `Problem`/`Approach`/`Metrics`, preserve user-stated goals, and derive how the current node serves them. If the link is not supported by the tree and latest user request, do not invent it. `CurrentResult` directly states verified present capability/evidence, the remaining gap, and whether the relevant goal can currently be claimed reached; numbers are optional. Concrete execution stays in `NextIdea` and evidence.

- Update the smallest relevant node when problem understanding, solution rationale, user-visible capability, active constraints, or conclusions change. Code edits, tool calls and test runs alone do not require a tree write. If the explanation is still accurate, leave it unchanged; work traces stay in conversations and runtime logs, never in business nodes or subtrees.

- Replace or delete stale content instead of adding tombstones like "deleted on ...".
- Before adding text, refine the touched node/edge: remove duplicated, superseded, or process-only notes.
- Keep hard budgets: one `Problem`; current-only `Approach` <=4 bullets; `CurrentResult` is one goal-relative status with <=3 verified facts / 500 chars; `RootCauseAnalysis` <=2 sentences / 350 chars; at most 2 cases; one executable `NextIdea`.
- For big-tree cleanup, measure before/after bytes, lines, over-budget fields, and long lines (>240 chars). Touch the current path plus the top 8-15 over-budget nodes; target >=25% reduction in touched-node text and >=30% fewer long lines, unless preserved facts block that.
- Upper nodes explain the necessary background, core problem, solution and why it works, success criteria, and current conclusions in plain Chinese. Keep important meaning inside nodes so readers need no external Markdown document; references are optional verification. Child nodes explain the principles of distinct subproblems; work traces belong in conversations and runtime logs, not in any business node or subtree. Do not copy whole child trees. Follow `llm-task-tree/AGENTS.node-writing.md` for field guidance and an example.
- If old text conflicts with the current method, rewrite/delete the old text; do not keep both old and new methods live.
- Node semantic fields default to concise Chinese. Keep only familiar terms such as `LLM`, `token`, `API`, exact names, IDs, paths, and URLs; translate complex English domain terminology or move it to evidence.
- Do not paste code, JSON, commands, formulas, raw data rows, stack traces, or logs into nodes. This rule overrides older inline-sample examples in the frozen detailed protocol.
- `Input`/`Output` explain the information needed and effect produced in the real application; file paths are optional evidence, not the content itself. Raw samples belong in previewable evidence files.
- Add a new node only for a genuinely separate subproblem with distinct input/output/metrics.
- The tree expresses problem-solving logic, not execution order. Only edit `scripts/project.json` or `scripts/run.json` when the user explicitly requests flow changes.
- Tree saves and postflight do not synchronize or audit flow alignment and do not generate or require step records. Keep conclusions in the relevant nodes; use real tests to validate delivered behavior.
- Do not over-refine: preserve current measured facts, unresolved risks, user decisions, and active constraints.

**Every task — read-only tree context (default)**

1. If an Agent execution scope is active, execute only its assigned nodes; `GraphState.Current/Next` is background. Otherwise read `task-tree.md` and use `GraphState.Current`, `GraphState.Next`, and the **Next node's `NextIdea`**. `NextPlan` is a possibly stale user memo and MUST NOT be executed.
   This advisory-only policy overrides older executable-NextPlan wording retained in the frozen full protocol for audit compatibility.
   Also read ROOT `Problem`/`Approach`/`Metrics`; verify completed claims from evidence and do not treat plans, filenames, screenshots, or intended designs as proof.
2. Treat the tree as authoritative; chat history and orphan files are evidence only.
3. **Do not** Read `llm-task-tree/AGENTS.task-tree.md`, tree skills, or `scripts/README.md` unless this turn will **edit** the tree or **edit execution flow** (below).

**When you WILL edit the task tree** (write/create/repair `task-tree.md`, `subtrees/*.md`, nodes, edges, or GraphState)

- Node prose: follow `llm-task-tree/AGENTS.node-writing.md`; nothing else must be read first.
- New node, edge, or tree file: also read `llm-task-tree/skills/task-tree-grill/` (skill and schema reference).
- Back up to `versions/<timestamp>_<原因>.md` only before a restore or wholesale rewrite; ordinary field edits need none.
- Order: all nodes, then `# GraphState`, then `# Edges`.

Cursor: `.cursor/rules/llm-task-tree-edit.mdc`

**When you WILL edit execution flow** (write `scripts/project.json`, `scripts/run.json`, or `PUT /api/flow-script`)

Before any write, **must Read in order** (same turn, before editing):

1. **`scripts/README.md`** — schema、块类型、何时改/不改、保存与备份（**执行流程的权威写法**）
2. Current **`scripts/project.json`** (and **`scripts/run.json`** if editing run mode)
3. Skim **`task-tree.md`** (+ relevant `subtrees/*.md`) for valid **`nodeId`** values

Then backup to `scripts/versions/project/` or `scripts/versions/run/` (or use API with default backup). **Execution order lives in scripts, not in node ID sort or graph layout.**

Cursor: `.cursor/rules/llm-task-tree-flow-edit.mdc` · Full gate: `llm-task-tree/AGENTS.task-tree.md` §1c

**End of task — only if you edited the tree or flow this turn**

1. Update the smallest relevant node(s) and/or `blocks`, and say in one line what changed.
2. For node `Input`/`Output`, write a short Chinese description plus optional paths; do not paste raw samples or code.
3. If flow changed, note it in the affected node's `Notes`.
4. If a tree/subtree changed, `task_tree_check_compact` may be run for a look. It is advisory: fix what it reports when the fix is real, never truncate facts, and never let it hold up the task.

**No tree yet**

Create from `llm-task-tree/templates/task-tree.starter.md`, or run **task-tree-grill** (Read tree paths above first).

**UI**: `llm-task-tree/打开任务图.cmd` → **关系图 | 执行流程** for `scripts/project.json` / `scripts/run.json`.
<!-- llm-task-tree:end -->
