// Loaded before every test file (npm test): Claude's own folder and Tail's own folders point at temp dirs, so no test
// ever writes into the real ~/.claude or ~/.config/0effort-tail of the machine running the suite.
// A remote session's container keeps the device's token and key in TAIL_SECRET_DIR and its workspaces in
// TAIL_CONFIG_DIR (both set for the whole container): the suite run inside a session once replaced the session's own
// credentials with a test server's, and every later version went there (404, then unreachable). Secrets now follow
// each test's config dir, and the default config dir is a temp one.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.TAIL_TEST_CLAUDE) {
  const dir = mkdtempSync(join(tmpdir(), 'tail-claude-home-'))
  const config = mkdtempSync(join(tmpdir(), 'tail-config-'))
  process.env.CLAUDE_CONFIG_DIR = process.env.TAIL_TEST_CLAUDE = dir
  process.env.TAIL_CONFIG_DIR = config
  delete process.env.TAIL_SECRET_DIR
  process.on('exit', () => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(config, { recursive: true, force: true })
  })
}
