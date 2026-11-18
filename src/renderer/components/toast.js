/**
 * Toasts, announced instead of merely drawn.
 *
 * Two live regions: everything routine is polite, and a refusal is assertive so
 * a screen reader says it without waiting for whatever is being read. The kind
 * still drives the colour, but the text always carries the meaning.
 */

export function createToaster({ polite, assertive } = {}) {
  return function toast(message, kind = 'info') {
    const severe = kind === 'bad';
    const target = severe ? assertive || polite : polite || assertive;
    if (!target) return;
    // A burst of messages must not push the pane away; the newest four stay.
    while (target.children.length >= 4) target.firstElementChild.remove();
    const node = document.createElement('div');
    node.className = `toast ${kind}`;
    node.setAttribute('role', severe ? 'alert' : 'status');
    node.textContent = String(message == null ? '' : message);
    target.append(node);
    setTimeout(() => node.remove(), severe ? 9000 : 5000);
  };
}
