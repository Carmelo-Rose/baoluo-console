# Console frontend

Node 24 is suitable for this project's Vite dependencies. Run `npm ci`, `npm run build`, and the focused frontend tests in this directory. The build publishes the Arco assets to `../console/web/arco/` and copies its entry document to `../console/web/index.html`.

The frontend uses relative Console API routes. It does not connect directly to a Gateway management port or hold a service credential. Third-party notices are retained in this directory and in `../console/web/arco/`.

The project-service list displays `dsh-gateway`, then `dsh-web`, followed by all other projects in their original API/configuration order. Change `preferredProjectIds` in `src/project-order.ts` to adjust this display preference, then rebuild. This order is based on the existing overview gateway priority and DSH's core service role, not measured usage frequency. It does not change service startup order, dependencies, automatic startup, or permissions.
