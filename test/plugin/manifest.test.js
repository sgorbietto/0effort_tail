import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
import { PLUGIN_VERSION } from '../../shared/protocol.js'

const json = path => JSON.parse(readFileSync(root + path, 'utf8'))

test('the plugin and marketplace manifests name the same plugin and every hook script exists', () => {
  const plugin = json('.claude-plugin/plugin.json')
  const market = json('.claude-plugin/marketplace.json')
  assert.equal(market.name, '0effort-tail')
  assert.equal(plugin.name, '0effort-tail')
  assert.equal(market.plugins[0].name, plugin.name)
  assert.equal(market.plugins[0].source, './')
  const { hooks } = json('hooks/hooks.json')
  assert.deepEqual(Object.keys(hooks).sort(), ['SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit'])
  for (const groups of Object.values(hooks))
    for (const { command } of groups.flatMap(g => g.hooks)) {
      assert.ok(command.startsWith('"${TAIL_NODE:-node}" '), 'Node by TAIL_NODE when the PATH lacks it')
      const script = command.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/)[1]
      assert.ok(existsSync(root + script), script)
    }
  assert.ok(hooks.SessionStart[0].hooks[0].timeout >= 600, 'a restore at session start must not be cut short')
  const tail = readFileSync(root + 'commands/tail.md', 'utf8')
  assert.match(tail, /client\/cli\.js/)
  assert.match(tail, /allowed-tools: Bash\(node:\*\)/)
})

test('the version the client reports is the plugin version', () => {
  assert.equal(PLUGIN_VERSION, json('.claude-plugin/plugin.json').version)
})
