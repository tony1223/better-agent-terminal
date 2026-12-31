import * as assert from 'assert'
import { readFileSync } from 'fs'
import { permissionActions, permissionIndexOf } from '../renderer/src/utils/permission-options'

function testLayouts() {
  assert.deepEqual([...permissionActions(true)], ['yes', 'dontAskAgain', 'no', 'custom'])
  assert.deepEqual([...permissionActions(false)], ['yes', 'no', 'custom'])

  assert.equal(permissionIndexOf(true, 'no'), 2)
  assert.equal(permissionIndexOf(true, 'custom'), 3)
  // Without suggestions the card hides "don't ask again" and everything below
  // it moves up one row. Esc used to send 2 here, which is the custom reply.
  assert.equal(permissionIndexOf(false, 'no'), 1)
  assert.equal(permissionIndexOf(false, 'custom'), 2)
  assert.equal(permissionIndexOf(false, 'dontAskAgain'), -1, 'a hidden option has no position')

  for (const show of [true, false]) {
    assert.equal(permissionActions(show)[permissionIndexOf(show, 'no')], 'no',
      'the position of "no" must select "no"')
  }
}

// Rendering the panel is out of reach here, so pin the wiring in the source.
function testPanelWiring(file: string) {
  const panel = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')

  const escDeny = panel.split('\n').find(line => line.includes('// Deny'))
  assert.ok(escDeny, `${file}: Esc deny branch not found`)
  assert.ok(escDeny.includes('handlePermissionSelect(permissionNoIndex)'), `${file}: Esc must deny through permissionNoIndex`)

  const nKey = panel.split('\n').find(line => line.includes("e.key === 'n' || e.key === 'N'"))
  assert.ok(nKey, `${file}: N shortcut not found`)
  assert.ok(nKey.includes('handlePermissionSelect(permissionNoIndex)'), `${file}: N must deny through permissionNoIndex`)

  // The custom reply sat at a fixed position 3, which does not exist when
  // "don't ask again" is hidden: Enter in the text box did nothing.
  for (const stale of ['permissionFocus === 3', 'setPermissionFocus(3)', 'handlePermissionSelect(3)']) {
    assert.ok(!panel.includes(stale), `${file}: hard-coded custom position left: ${stale}`)
  }
  // The card rows take their positions from the same helper as the keyboard.
  assert.ok(!/showDontAskAgain \? \d : \d/.test(panel), `${file}: option positions must come from permission-options`)
  assert.ok(panel.includes('onFocus={() => setPermissionFocus(permissionCustomIndex)}'),
    `${file}: the custom text box must focus its own position`)
  assert.ok(panel.includes('const action = permissionActions(showDontAskAgain)[choice]'),
    `${file}: handlePermissionSelect must map positions through permissionActions`)
}

testLayouts()
testPanelWiring('renderer/src/components/ClaudeAgentPanel.tsx')
testPanelWiring('renderer/src/components/CodexAgentPanel.tsx')
console.log('permission-options: all tests passed')
