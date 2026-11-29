// Loaded before every test file (npm test): Claude's own folder points at a temp dir, so no test ever writes
// sessions or project folders into the real ~/.claude of the PC running the suite.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.TAIL_TEST_CLAUDE) {
  const dir = mkdtempSync(join(tmpdir(), 'tail-claude-home-'))
  process.env.CLAUDE_CONFIG_DIR = process.env.TAIL_TEST_CLAUDE = dir
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
}
