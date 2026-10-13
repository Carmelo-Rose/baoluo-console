# Console frontend

Node 24 is suitable for this project's Vite dependencies. Run `npm ci`, `npm run build`, and the focused frontend tests in this directory. The build publishes the Arco assets to `../console/web/arco/` and copies its entry document to `../console/web/index.html`.

The frontend uses relative Console API routes. It does not connect directly to a Gateway management port or hold a service credential. Third-party notices are retained in this directory and in `../console/web/arco/`.

The Baoluo 「反馈与评价」 page (`/#/baoluo/feedback`) reviews member ratings and `/feedback` reports through `GET /api/baoluo/feedback`, `/feedback/item`, `/feedback/export` and `PUT /api/baoluo/feedback/triage`; it needs the Gateway feedback API and a DSH runtime with the `feedback-ledger` plugin.

The project-service list groups known service IDs by purpose using `src/project-presentation.ts`, with a dedicated DSH section first. Within each section, projects keep their API/configuration order except for the preferences in `src/project-order.ts` (`dsh-gateway`, then `dsh-web`). Unrecognized IDs appear under Other. Search covers service names, purposes, and tags; filters apply across all groups and empty groups are hidden. Technical names, paths, ports, PIDs, and tags are available through the keyboard-accessible Details dialog. This is display metadata, not measured usage frequency; it does not change service startup order, dependencies, automatic startup, or permissions. Rebuild after changing display metadata.
