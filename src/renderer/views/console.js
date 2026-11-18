/**
 * The Console tab: one command, its output, and the handful of commands that
 * answer the questions people actually ask a server.
 */

import { esc } from '../lib/dom.js';

const QUICK = ['uptime', 'df -h', 'free -m', 'docker ps', 'ss -ltn', 'journalctl -n 30 --no-pager'];

export function consoleBody(server, consoleState = {}) {
  return `
    <p class="busy" data-copy-keep style="max-width:720px;line-height:1.5">Runs on ${esc(server.host)} as ${esc(server.user)}. The command goes straight to the remote shell; the output is its stdout and stderr.</p>
    <div class="console-bar">
      <input class="text-input" id="console-command" aria-label="Command to run on the server" placeholder="systemctl status docker --no-pager" value="${esc(consoleState.command)}" autocomplete="off" spellcheck="false" />
      <label class="checkbox" style="margin:0"><input type="checkbox" id="console-sudo" ${consoleState.sudo ? 'checked' : ''} /> sudo</label>
      <button class="btn primary" data-sact="run" ${consoleState.busy ? 'disabled' : ''}>${
        consoleState.busy ? '<span class="spinner"></span> Running' : 'Run'
      }</button>
    </div>
    <div class="logs"><pre>${esc(consoleState.output || '(no output yet)')}</pre></div>
    <div class="console-quick">
      ${QUICK.map((cmd) => `<button class="btn" data-sact="quick" data-cmd="${esc(cmd)}">${esc(cmd)}</button>`).join('')}
    </div>`;
}
