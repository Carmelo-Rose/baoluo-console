# Baoluo Console

FastAPI control plane with an Arco/Vue frontend and a ConsoleAgent. Administrators authenticate against the Console's own SQLite database. The Console forwards supported Baoluo operations to a separately installed Gateway over its loopback management API.

This repository starts from a reviewed clean source snapshot approved for isolated integration. It includes the source checkout's current frontend changes and excludes Git metadata, production project/task definitions, production UI evidence, local agent plans, and machine-specific installation scripts. Prior Git history is deliberately excluded; the original repository and working changes remain preserved separately.

See [the Linux handoff](integration/LINUX_HANDOFF.md) for fake-data integration prerequisites and the remaining ConsoleAgent portability work. Example configurations use loopback addresses and disposable paths. Never substitute production data or credentials.

## Dependencies

Python with `requirements.txt`; Node 24 for the frontend and standalone Gateway. Build the frontend with `npm ci` and `npm run build` in `frontend/`. Serve the Console by running `python -m uvicorn app.main:app` from `console/`, with `CONSOLE_CONFIG`, `CONSOLE_PROJECTS`, and `CONSOLE_TASKS_CONFIG` pointing to isolated configuration files.

Production files named `config.yaml`, `projects.yaml`, `tasks.yaml`, databases, logs, credentials, and generated state stay outside the source repository. The Gateway and DSH runtime are separate dependencies and are not included here.
