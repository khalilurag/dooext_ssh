/**
 * The action registry.
 *
 * The server pane used to dispatch through one switch with hundreds of cases,
 * which is why a change to one tab risked touching the file everywhere. An
 * action is now a named handler in a module of its domain, registered once:
 *
 *   registerAction('users-refresh', ({ server }) => …)
 *
 * `onServerAction` asks the registry first and only falls back to the switch
 * for the cases that have not been migrated yet, so the migration can be done a
 * domain at a time with no behaviour change in between.
 */

const registry = new Map();

export function registerAction(name, handler) {
  if (!name || typeof handler !== 'function') {
    throw new TypeError('An action needs a name and a handler.');
  }
  registry.set(String(name), handler);
  return handler;
}

export function registerActions(map) {
  for (const [name, handler] of Object.entries(map || {})) registerAction(name, handler);
}

export function hasAction(name) {
  return registry.has(String(name));
}

export function runAction(name, context = {}) {
  const handler = registry.get(String(name));
  if (!handler) return undefined;
  return handler(context);
}

/** Every registered name, for the command palette and for tests. */
export function actionNames() {
  return [...registry.keys()].sort();
}
