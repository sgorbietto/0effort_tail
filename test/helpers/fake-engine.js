// A stand-in for the Agent SDK's query() in the remote session tests (TAIL_ENGINE). For each message it writes the
// text into from-claude.txt and answers in the SDK's message shapes; "ask" makes it ask a question, "permission" ask
// to run a command, both through canUseTool like Claude Code does. It logs the options it was given.
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function query({ prompt, options }) {
  if (process.env.FAKE_ENGINE_LOG)
    appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ resume: options.resume ?? null, forkSession: options.forkSession ?? false, settingSources: options.settingSources }) + '\n')
  let stop = false
  async function* run() {
    yield { type: 'system', subtype: 'init', model: 'fake-model', permissionMode: 'default', session_id: 'fake-chat', plugins: [], skills: [], mcp_servers: [] }
    for await (const message of prompt) {
      const text = message.message.content
      const token = options.env?.CLAUDE_CODE_OAUTH_TOKEN ? 'token ok' : 'no token'
      if (text.includes('ask')) {
        const r = await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }] })
        yield { type: 'assistant', message: { content: [{ type: 'text', text: `answer: ${r.behavior === 'allow' ? r.updatedInput.answers['Which one?'] : 'none'}` }] } }
      }
      if (text.includes('permission')) {
        const r = await options.canUseTool('Bash', { command: 'rm -rf build' }, { suggestions: [] })
        yield { type: 'assistant', message: { content: [{ type: 'text', text: `bash: ${r.behavior}` }] } }
      }
      writeFileSync(join(options.cwd, 'from-claude.txt'), text)
      yield { type: 'assistant', message: { content: [{ type: 'text', text: `${token}: ${text}` }, { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: 'from-claude.txt' } }] } }
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'written', is_error: false }] } }
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1 }, seven_day: { utilization: 0.1, resetsAt: 2 } } } }
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0.01, duration_ms: 5, num_turns: 1 }
      if (stop) return
    }
  }
  const it = run()
  return Object.assign(it, { interrupt: async () => (stop = true) })
}
