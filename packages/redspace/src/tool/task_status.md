Check a task started with `background=true`. While independent work remains, do it. When you need the result, use `wait=true` instead of repeatedly polling.

Status includes `task_id`, `state` (running, completed, error, cancelled) and progress or final output in `<task_result>` or `<task_error>`. A stall warning can reflect a long operation. It never cancels the job. Consider cancellation for a confirmed stall. Treat findings from cancelled tasks as incomplete and unverified.

To steer a running child as its direct parent, send only `task_id` and a nonblank `message`. The task keeps its settings and workspace. The receipt includes `message_id` and `delivery` (queued or delivered). Queued guidance is saved for the next step and has yet to be consumed. Collect the final result separately.
