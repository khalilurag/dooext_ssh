/**
 * Moving around the server pane: re-read, switch sub-view, follow on a timer,
 * close, or go to Settings. They were five cases in the middle of the dispatch
 * switch; they are the first domain to live in the registry.
 */

import { registerActions } from '../actions.js';

export function registerNavigationActions(app) {
  registerActions({
    refresh: () => app.loadServerTab(),

    subnav: ({ trigger }) => {
      const group = trigger.dataset.group;
      const view = trigger.dataset.view;
      if (group && view && app.state.subnav[group] !== undefined) {
        app.state.subnav[group] = view;
        app.renderMain();
      }
      return undefined;
    },

    'tab-auto': async () => {
      const tab = app.state.serverTab;
      if (app.state.serverAuto.has(tab)) app.state.serverAuto.delete(tab);
      else app.state.serverAuto.add(tab);
      app.renderMain();
      if (app.state.serverAuto.has(tab)) await app.loadServerTab();
      return undefined;
    },

    close: () => {
      app.stopJournalFollow();
      app.stopServerTicker();
      app.state.server = null;
      app.renderServers();
      return app.renderMain();
    },

    'settings-servers': () => app.openSettings(),
  });
}
