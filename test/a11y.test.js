'use strict';

/**
 * Accessibility contract.
 *
 * Two checks that can run without a display:
 *
 * 1. axe-core over the real `index.html` shell, so the skip link, the labelled
 *    navigation columns, the theme switch and the live regions are audited as
 *    they ship.
 * 2. WCAG contrast for the colour pairs the design system actually uses, in
 *    both themes. The tokens are the single source of colour now, so this
 *    catches a palette mistake before anyone sees it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const axe = require('axe-core');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const SHELL = fs.readFileSync(path.join(RENDERER, 'index.html'), 'utf8');
const TOKENS = fs.readFileSync(path.join(RENDERER, 'tokens.css'), 'utf8');

function parseTokens(block) {
  const tokens = {};
  for (const match of block.matchAll(/--([\w-]+):\s*([^;]+);/g)) tokens[match[1]] = match[2].trim();
  return tokens;
}

function blockOf(selector) {
  const index = TOKENS.indexOf(selector);
  if (index < 0) throw new Error(`missing block ${selector}`);
  return TOKENS.slice(index, TOKENS.indexOf('\n}', index) + 2);
}

function channel(value) {
  const number = parseInt(value, 16) / 255;
  return number <= 0.03928 ? number / 12.92 : ((number + 0.055) / 1.055) ** 2.4;
}

function luminance(hex) {
  const value = String(hex).replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  return 0.2126 * channel(full.slice(0, 2)) + 0.7152 * channel(full.slice(2, 4)) + 0.0722 * channel(full.slice(4, 6));
}

function contrast(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function resolve(tokens, name) {
  const value = tokens[name];
  if (!value) throw new Error(`no token --${name}`);
  const alias = /^var\(--([\w-]+)\)$/.exec(value);
  return alias ? resolve(tokens, alias[1]) : value;
}

const PAIRS = [
  ['text', 'surface-1', 4.5],
  ['text', 'surface-2', 4.5],
  ['text-soft', 'surface-1', 4.5],
  ['text-muted', 'surface-1', 4.5],
  ['text-faint', 'surface-1', 3],
  ['on-accent', 'accent-fill', 4.5],
  ['ok-strong', 'ok-soft', 4.5],
  ['warn-strong', 'warn-soft', 4.5],
  ['bad-strong', 'bad-soft', 4.5],
  ['shell-text', 'shell-bg', 4.5],
  ['shell-text-soft', 'shell-bg', 4.5],
];

const LIGHT = parseTokens(blockOf(':root {'));

for (const [label, selector] of [
  ['light', ':root {'],
  ['dark', ':root[data-theme="dark"] {'],
]) {
  test(`the ${label} palette meets WCAG AA on the pairs the views use`, () => {
    // The dark block only overrides what differs, so it inherits the rest.
    const tokens = { ...LIGHT, ...parseTokens(blockOf(selector)) };
    const failures = [];
    for (const [foreground, background, minimum] of PAIRS) {
      const ratio = contrast(resolve(tokens, foreground), resolve(tokens, background));
      if (ratio + 0.01 < minimum) failures.push(`--${foreground} on --${background}: ${ratio.toFixed(2)} < ${minimum}`);
    }
    assert.deepEqual(failures, []);
  });
}

test('the shell has no axe-core violations at WCAG 2.0 A and AA', async () => {
  const dom = new JSDOM(SHELL, { pretendToBeVisual: true, runScripts: 'dangerously', url: 'http://localhost/' });
  const { window } = dom;
  const script = window.document.createElement('script');
  script.textContent = axe.source;
  window.document.head.append(script);
  const results = await window.axe.run(window.document, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
  });
  const summary = results.violations.map((violation) => `${violation.id} (${violation.nodes.length})`);
  // Plain length check: the array comes from jsdom's realm, not this one.
  assert.equal(summary.length, 0, summary.join(', '));
});

test('the shell carries the landmarks and live regions the app relies on', () => {
  const { window } = new JSDOM(SHELL);
  const document = window.document;
  assert.equal(document.documentElement.getAttribute('lang'), 'en');
  assert.ok(document.querySelector('a.skip-link[href="#main"]'), 'skip link');
  assert.ok(document.querySelector('#toasts[aria-live="polite"]'), 'polite live region');
  assert.ok(document.querySelector('#alerts[aria-live="assertive"]'), 'assertive live region');
  assert.ok(document.querySelector('nav.projects[aria-label="Applications"]'), 'labelled applications nav');
  assert.ok(document.querySelector('nav.projects[aria-label="Servers"]'), 'labelled servers nav');
  const unnamed = [...document.querySelectorAll('button')].filter(
    (button) => !button.textContent.trim() && !button.getAttribute('aria-label') && !button.querySelector('title'),
  );
  assert.deepEqual(unnamed.map((button) => button.id || button.className), []);
});
