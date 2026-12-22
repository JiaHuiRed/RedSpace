Handle focused lookups directly. Use a suitable agent for broad research.

- Prefer direct implementation when you have the context or the user's intent is hard to convey. Delegate self-contained changes only if the benefits outweigh briefing, review and integration costs.
- Pick an available `subagent_type` by role. For new tasks with listed tiers, pick `model_tier` by reasoning needs.
- Give the goal, scope, constraints and relevant file ranges. For a short lookup start with `FIND quick`. Ask for findings and source locations. For implementation include acceptance checks and request actual changes, validation and risks.
- Write `prompt` as the assignment itself: “Trace sign-in and return the entry point and callers.” Omit role labels such as “read-only” and restrictions already enforced by `subagent_type`.
- Set `task_id` only to resume a supported subagent session; its prior context is preserved. `explore` does not accept `task_id` resumes.
- `isolation="worktree"` gives the agent a separate directory and branch. Its edits stay there; inspect and integrate them before treating the parent workspace as changed. Omit isolation for read-only investigation unless a separate environment is needed.
- Subagent output is not a user-facing reply. Inspect its evidence, verify consequential conclusions, then report the result to the user.
- Independent agents may run concurrently. Do not assign overlapping files or shared resources to concurrent mutating agents.
- Difficulty or the first failed attempt is not a stopping condition. Ask the agent to pivot on evidence and report only a concrete persistent blocker.
