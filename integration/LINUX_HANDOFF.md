# Isolated Linux integration handoff

Status: clean snapshot publication and isolated integration approved. Old Git history and production artifacts are excluded. No real Linux test has run yet.

## Source and dependencies

- Console source base: `fbeee0a37a124780822f38c048eb115df75213e3`, with the original working tree's current frontend changes copied where in the selected source scope. The original checkout and its linked worktree remain separate and untouched.
- Gateway source inspected: `993040d4f7d0e8ecc98934dc8f680f8dc3f52703`. It has no configured Git remote. The requested Console repository does not supply Gateway source or an installation artifact; the cloud run needs that dependency separately.
- The deployment examined uses DSH `0.2.1-alpha.1`, deployment bundle `1.0.1`, and DSH build source `583b27fd11def51747513e46a090f8aa091208d9`. These are compatibility reference points, not a cloud-tested version set.
- Use a Linux-built, version-pinned DSH installation and matching Baoluo deployment bundle. Do not copy Windows `node_modules`, native add-ons, databases, environments, or the production runtime directory. Gateway runs the installed `dsh web` profile under plain Node, not arbitrary package binaries or a mixed source/artifact tree.
- Node >=24, Python >=3.11, and existing dependency access are required. Console has no PostgreSQL runtime dependency; it uses a disposable SQLite path.

## Minimal configuration

The examples use `/workspace/baoluo-lab` as a disposable lab root, public Console port 18090, public Gateway port 19090, management port 19091, and tenant ports starting at 14100. All listeners are loopback. Substitute the lab root and the separate Gateway checkout path consistently; never point them at an existing service or production data.

Before launching, the cloud operator must provide only public dummy fixtures: a lab-only service-credential file with at least 32 characters, fresh fake business users, and an independent fake Console administrator. Console and Gateway must refer to the same lab credential file. No GitHub credential should be generated or reconfigured. Do not copy any production credential file or `.env`.

Copy `integration/gateway.example.yaml` into `<LAB_ROOT>/gateway-data/config/gateway.config.yaml`. Place the Console examples in the lab configuration directory, leaving source files unchanged. Set `CONSOLE_CONFIG`, `CONSOLE_PROJECTS`, and `CONSOLE_TASKS_CONFIG` to those absolute example paths. Bootstrap only a disposable Console administrator using its documented `python -m app.manage init-admin` interface. Create fake Gateway members with its documented `node dist/bin.js adduser <name> [password] --role member` interface, with `DSH_GATEWAY_DATA=<LAB_ROOT>/gateway-data`. These commands write only the lab fixture data and have not been run as part of this handoff.

Launch Gateway from its separately supplied checkout with `DSH_GATEWAY_DATA=<LAB_ROOT>/gateway-data node dist/bin.js serve`. Launch Console from this candidate's `console/` with `python -m uvicorn app.main:app --host 127.0.0.1 --port 18090`. Gateway starts the installed DSH tenant process on demand after a fake business login; requesting only its public status endpoint does not demonstrate DSH startup.

## Linux gaps requiring review

ConsoleAgent cannot currently import on Linux: `agent/procman.py:43` directly uses `subprocess.CREATE_NEW_PROCESS_GROUP`. Its process start uses Windows creation flags (`:324`), stop invokes `taskkill` (`:414`), and scheduled-task discovery calls `powershell.exe` (`:480`). Windows BAT/VBS/Task Scheduler installers are excluded from this candidate. No production process-control code has been changed.

Tier 1 should run Console, Gateway, and a DSH tenant manually, with `manage: observe` and no Agent. Management API data/permission tests are possible through the real services; project start/stop controls are expected to be unavailable. Tier 2 needs a small reviewed platform adjustment: guarded Windows creation flags, POSIX process-session/tree shutdown with ownership checks, and no Windows scheduled-task discovery on Linux. Preserve Windows behavior and test termination against disposable child trees, not real services.

The Gateway's Luopan overlays have Windows-specific database defaults (`tenant.cordis.patch.yml:40`, `:122`, and `bundle/product-pipeline.cordis.yml:95`). Point `LUOPAN_DB_PATH` to a fake lab database or provide a test-only later overlay that disables the external Luopan/collector rows. Do not connect production collectors, devices, company PostgreSQL, billing providers, or external model endpoints. Feature/entitlement catalogs must still match the installed DSH composition; do not bypass their startup checks.

## Cloud acceptance evidence to collect

1. Record exact Console/Gateway commit SHAs and installed DSH/bundle versions. Save process startup results and loopback listeners.
2. Verify `GET /__gw/status` identifies Gateway, public-port management routes remain closed, and unsigned loopback management requests are rejected.
3. Using fake administrator/member fixtures, verify independent login, signed Console-to-Gateway requests, role/feature/entitlement reads, fake-state writes with ETag/If-Match, and audit attribution.
4. Log in as a fake member and verify a real DSH tenant starts with its own lab home and role/model/admin overlays. Inspect a non-billable page or metadata only; do not submit a generation or real model task.
5. Verify a fake business role does not grant Console administrator access. Only after the Agent portability work, test start/stop/restart and child cleanup in the disposable environment.

Local checks can validate examples and the Python bridge with an ASGI client plus a mocked upstream. They do not demonstrate a real Gateway/DSH handshake, Linux process lifecycle, browser rendering, or cloud success.

Completed local check: `python integration/check_local_bridge.py`. It validated the actual Console configuration/project models, all candidate Python syntax, rejection of unauthenticated requests, independent fake administrator login, HMAC signing and trusted actor forwarding, rejection of browser actor substitution, and ETag forwarding. The upstream used HTTPX MockTransport; the run made zero network requests and created only disposable local fixture data. The first example validation exposed YAML 1.1 interpreting unquoted `no` as a boolean; the example now uses the string `'no'` required by the actual project model. No frontend build or real Linux/Gateway/DSH run has been claimed.
