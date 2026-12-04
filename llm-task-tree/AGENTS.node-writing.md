# Node Writing Policy

This policy applies whenever an Agent writes node prose in `task-tree.md` or `subtrees/*.md`. It overrides older examples in the frozen canonical protocol that ask for inline JSON, SQL, command output, or other raw samples.

## Human-Readable Problem And Solution

- The tree explains the problem and the reasoning behind the solution. Upper nodes retain enough background, the core question, the approach and its causal reason, success criteria, and current conclusions to make sense on their own. A parent is not merely a result counter or a list of links.
- Use plain Chinese. Explain “因为什么，所以采用什么，这样解决什么”; do not invent a reason or a verified result. Replace obsolete explanations in place.
- Use `Notes` for necessary background and active assumptions, `Problem` for the question, `Approach` for the solution and why it works, and `Metrics` for observable user outcomes. Fill only relevant fields; do not manufacture content for a template.
- `Input` and `Output` explain what the real application needs and produces, such as patient information and an appointment confirmation. File locations are optional supporting references, not a substitute for this meaning.
- Important background, decisions, reasons, criteria, and conclusions belong directly in the node. “详见某md” is insufficient. A reader must not need an external document to understand the solution; exact original evidence may still be kept separately for verification.
- Do not record command sequences, read/write narration, test ledgers, or worker handoffs in any business node or subtree. Keep these work traces in conversations and existing runtime logs; child nodes explain distinct subproblems and their principles. When an operation changes the method, constraint, or conclusion, record that implication instead of the operation history.
- Do not duplicate a whole child subtree or conversation. Keep the existing focused model-context projection and field budgets; this writing rule does not require another model summarization call.

Example (illustrates writing, not a claim about the current project):

- Background: 医生同一时段只能接诊一人。
- Problem: 怎样避免两人约到同一时段？
- Approach: 因为两人可能同时提交，所以保存时原子占用时段；只有一人成功，另一人重新选时段。
- Input / Output: 医生、时段、患者 → 预约确认或可重选的提示。
- Metrics: 同时预约不能重复占用，失败者能继续选。
- CurrentResult: 已能防重复预约；取消后能否重新预约尚待验证。

Do not replace this explanation with “读了文件、改了接口、跑了测试，详情见报告”.

## Explanation And Research Nodes

- Explain the method itself, not the process used to research it. Answer the node's question: what changes, why that works, under what conditions, and what can fail.
- “Read two surveys”, “compared labels and models”, and “delivered an explanation” are work receipts, not the explanation. Replace them with the actual findings; report existence is not content acceptance.
- Example, not a project fact: human step labels teach local correctness; successful continuation fractions estimate completion under the specified model and budget. These scores differ, so they cannot be used interchangeably. Inference may rank/search candidates; training may filter data or supply rewards. Actual task improvement still needs verification.
- A reader should be able to explain the mechanism without opening a report. Keep provenance separately when needed, and do not introduce another summarization or review call.

## Language

- Write node titles, semantic fields, and edge explanations in concise Chinese by default.
- Familiar technical terms such as `LLM`, `token`, `API`, `MCP`, product names, model names, IDs, field names, file paths, and URLs may remain in their exact form when needed.
- Translate long or specialist English terminology into plain Chinese. In particular, do not place complex English medical, biological, legal, or other domain terminology in live nodes. Put the exact original term in an evidence file when retrieval or audit requires it.
- Avoid mixed Chinese-English prose when the English does not change identity or meaning.

## No Code In Nodes

- Do not paste source code, fenced code blocks, JSON, YAML, CSV rows, SQL, shell commands, formulas, stack traces, or raw logs into semantic node fields.
- `Input` and `Output` contain a short Chinese description of what is consumed or produced, plus optional file paths. They do not contain raw samples.
- `CodeLoc` may contain file paths, line numbers, and symbol names. Other fields may mention a necessary path or identifier, but must explain the conclusion in Chinese.
- Keep exact code, commands, raw data, and detailed terminology in source files or existing evidence and runtime logs; do not create step records to satisfy tree maintenance. Keep the important explanation, solution reasoning, and conclusion in the node; an optional pointer supports verification.

## Goal-Relative CurrentResult

- Treat the user's explicit root goal, stage goal, and success definition as stable anchors. Do not replace them with a model-generated abstraction such as “the direction is correct”.
- `CurrentResult` directly answers the relevant goal in one compact status: what verified capability/evidence exists now, what remains missing, and therefore whether the goal can currently be claimed reached.
- Preserve the user's meaning even when wording is shortened. Numbers are optional evidence, not the definition of progress.
- A status containing only “已有进展”, “方向正确”, “基本完成”, or “仍需完善” is invalid because it does not tell the reader what state has actually been reached.

## Write Gate

Before writing, check each sentence:

1. Can an ordinary project reader understand it without decoding English jargon?
2. Is it a conclusion or constraint rather than raw evidence?
3. Does it avoid code-like syntax?
4. If this is `CurrentResult`, can the reader tell which user goal it answers, what is already true, what is still missing, and whether the goal is claimable now?
5. Can the reader understand the problem, solution, and reason without opening an external document? Are work traces absent from every business node and subtree?

If any answer is no, rewrite it in Chinese or move it to evidence before calling `task_tree_write`.
