# Console frontend

## Version announcements

Open **Baoluo → 版本公告** to choose features, order them, edit their media and copy, compare the DSH card, modal and history, and decide each take. Accounts with explicit menu lists need `/baoluo/announcements`. The FastAPI router enforces the same permission on media, history, decisions and exports. Existing Console session and write-origin rules apply.

BC stores the review database and SHA-256 named media in the `announcements/` directory beside the configured Console database. Keep this directory private and back up its files together. Edits require the current revision. A decision follows the feature ID, media, localized copy and action. Reordering and changing release dates preserve individual decisions.

Use **制作台** to create a production batch without a release date. Batches use a `studio-` key. The preview uses today's date. Select approved clips in **待发布** and add them to a dated edition. The server checks the original review at selection and export. Withdrawing approval stops pending reuse. The DSH release tool compares relevant Git changes against the reviewed commit before including a clip. A plain release skips the BC API. Only a post-deployment receipt archives the edition and marks the included clips as published. An export, preview or candidate build leaves the queue intact.

The isolated preview uses DSH's release overlay compiled into `console/web/release-viewer/`. To update it, run `node apps/web/scripts/release-demo/build-bc-viewer.mjs BC_REPO` in the matching DSH checkout. Preview actions describe the target without launching a real session. The DSH producer commands and credentials are documented in its `scripts/release-review/BC.md`. Agent recommendations arrive unselected, and recording is triggered on the producer machine. Reviewers can also create a version and attach files directly in BC.

Node 24 is suitable for this project's Vite dependencies. Run `npm ci`, `npm run build`, and the focused frontend tests in this directory. The build publishes the Arco assets to `../console/web/arco/` and copies its entry document to `../console/web/index.html`.

The frontend uses relative Console API routes. It does not connect directly to a Gateway management port or hold a service credential. Third-party notices are retained in this directory and in `../console/web/arco/`.

The Baoluo 「反馈与评价」 page (`/#/baoluo/feedback`) reviews member ratings and `/feedback` reports through `GET /api/baoluo/feedback`, `/feedback/item`, `/feedback/export` and `PUT /api/baoluo/feedback/triage`; it needs the Gateway feedback API and a DSH runtime with the `feedback-ledger` plugin.

The project-service list groups known service IDs by purpose using `src/project-presentation.ts`, with a dedicated DSH section first. Within each section, projects keep their API/configuration order except for the preferences in `src/project-order.ts` (`dsh-gateway`, then `dsh-web`). Unrecognized IDs appear under Other. Search covers service names, purposes, and tags; filters apply across all groups and empty groups are hidden. Technical names, paths, ports, PIDs, and tags are available through the keyboard-accessible Details dialog. This is display metadata, not measured usage frequency; it does not change service startup order, dependencies, automatic startup, or permissions. Rebuild after changing display metadata.
