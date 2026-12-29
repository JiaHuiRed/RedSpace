Run commands on ${os} (Shell: ${shell}). Use `workdir` for other directories, dedicated tools for file operations, `${tmp}` for scratch files (created automatically, access approved).

${commandSection}

For long tests, typechecks and builds, use background: true when independent work remains. Keep checked inputs stable. Prefer the original command over piping to tail; poll the bounded log instead. A PID confirms launch only. Before relying on a result, collect the exit receipt or wait with redspace-poll; never relaunch to check status.

Git: review status, diff and recent commits, stage only intended files, exclude secrets and match local style. Change config, skip hooks, use interactive mode, force-push or create empty commits only on explicit request. Fix failures with a new commit, do not amend the failed commit.
PR: check tracking and the full branch diff and commits against the base. Use gh and return the PR URL.
