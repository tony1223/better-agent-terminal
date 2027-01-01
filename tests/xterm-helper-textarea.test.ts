// GH #156: the IME anchor textarea (.xterm-helper-textarea) is pinned to the
// bottom-left so the candidate window has somewhere to attach. The stylesheet
// forces opacity: 1 !important, which beats fixImePosition's inline
// opacity = '0', so the 1px × 20px control paints as a white-bordered box.
// Opacity must stay non-zero (that is what lets the IME attach); the control
// itself has to be invisible through its chrome, not through opacity: 0.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync('renderer/src/styles/panels.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

function ruleBody(selector: string): string {
  for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (sel.trim() === selector) return body
  }
  throw new Error(`rule not found in panels.css: ${selector}`)
}

function decl(body: string, prop: string): string {
  const match = body.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i'))
  if (!match) throw new Error(`.terminal-panel .xterm-helper-textarea is missing ${prop}`)
  return match[1].trim()
}

const body = ruleBody('.terminal-panel .xterm-helper-textarea')

// The candidate window still anchors at the bottom-left of the window.
assert.equal(decl(body, 'position'), 'fixed !important')
assert.equal(decl(body, 'bottom'), '60px !important')
assert.equal(decl(body, 'left'), '220px !important')
assert.equal(decl(body, 'top'), 'auto !important')

// A zero opacity would hide the anchor from the IME. Keep a forced non-zero
// opacity, and do not let a non-important inline style win.
const opacity = decl(body, 'opacity')
assert.match(opacity, /!important$/, 'opacity must stay !important so xterm cannot reposition the anchor')
assert.doesNotMatch(
  opacity,
  /^0(?:\.0+)?(?:\s*!important)?$/,
  'opacity: 0 hides the IME anchor; hide the box without it (GH #156)',
)

// The element itself must not paint the bordered box from GH #156.
assert.equal(decl(body, 'background'), 'transparent !important')
assert.equal(decl(body, 'border'), '0 !important')
assert.equal(decl(body, 'outline'), 'none !important')
assert.equal(decl(body, 'color'), 'transparent !important')
assert.equal(decl(body, 'caret-color'), 'transparent !important')

console.log('xterm helper textarea visibility: passed')
