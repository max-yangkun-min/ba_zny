# Agent Board Project Bootstrap

Use this guide when an Agent Board project has just been created or when the
foreground session needs to verify that the project is ready for board-driven
headless work.

Your goal is to make sure the project has a usable Gitea repository with a
default branch and that the project record stores that repository.

## Fast Path

Use exactly one command:

```bash
blade kanban project bootstrap --project-id <project_id>
```

If the project creation message mentions imported files in a `.include`
directory, add the `--include` flag so those files are committed to the initial
repository:

```bash
blade kanban project bootstrap --project-id <project_id> --include <.include_path>
```

This command performs the full project repository setup in the host:

- creates or verifies the Gitea repository;
- if `--include` is provided, commits all files from that directory to the repo
  before branch protection is applied;
- initializes the default branch when a repo is created;
- protects the default branch so direct push and force push are disabled;
- writes the final `owner/name` repo value back to the Agent Board project;
- returns the updated project record.

Do not manually call Gitea with `curl` before trying this command. Do not run
`blade kanban project update` plus `blade kanban project get` as the default
path; `bootstrap` already does the write and verification.

## Required Input

The project id is provided in the project creation message. If it is missing,
run:

```bash
blade kanban project current
```

## Success Criteria

The project is ready for board-driven work only when
`blade kanban project bootstrap --project-id <project_id>` succeeds and the
output includes a non-empty `Gitea Repo`.

If the current session was created only to initialize a new project, stop after
the bootstrap command succeeds. Do not create, edit, or read project files; do
not implement app code; do not start services; do not create board cards. Reply
with one short sentence that the project is ready and include the final Gitea
repo.

In a normal app-dev conversation after bootstrap, create and start runnable
cards with one command:

```bash
blade kanban create --project-id <project_id> --title "<title>" --description "<self-contained task>" --agent default --solution-id app-dev --role-id default --status todo
```

## Failure Handling

- If the command reports missing `GITEA_URL` or `GITEA_TOKEN`, stop and say the
  runtime Gitea configuration is missing.
- If the command reports branch protection failure, stop and report that the
  project is not ready for background board work.
- If the command reports an existing configured repo is missing, ask the user
  whether to clear the repo or bind a different repo.
- Do not create board cards that need code changes until bootstrap succeeds.
