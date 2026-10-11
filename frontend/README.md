# Console frontend

Node 24 is suitable for this project's Vite dependencies. Run `npm ci`, `npm run build`, and the focused frontend tests in this directory. The build publishes the Arco assets to `../console/web/arco/` and copies its entry document to `../console/web/index.html`.

The frontend uses relative Console API routes. It does not connect directly to a Gateway management port or hold a service credential. Third-party notices are retained in this directory and in `../console/web/arco/`.
