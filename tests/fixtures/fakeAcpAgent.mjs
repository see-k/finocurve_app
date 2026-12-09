// A tiny ACP agent for tests: newline-delimited JSON-RPC on stdio.
// The prompt text picks the behavior: "tool" asks permission first, "hang" never
// finishes until cancelled, "slowcancel" winds down slowly after a cancel,
// anything else echoes. Replies say what they saw. Overlapping prompts in one
// session are rejected.
import { createInterface } from 'node:readline'

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })
const commandsFor = (mode) => [
  { name: 'review', description: `Review in ${mode}`, input: { hint: 'focus' } },
  { name: `only-${mode}`, description: '' },
]
const announce = (sessionId, mode) =>
  update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: commandsFor(mode) })
const sessions = new Map()
const waiting = new Map()
let next = 1
let nextPermission = 1000

async function prompt(msg, p, s) {
  s.turns += 1
  const text = p.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('')
  const images = p.prompt.filter((b) => b.type === 'image').length
  if (text.includes('slowcancel')) {
    // Takes a while to wind down after a cancel, like an agent finishing a tool call.
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial work' } })
    await new Promise((resolve) => { s.cancel = resolve })
    await new Promise((resolve) => setTimeout(resolve, 400))
    return send({ id: msg.id, result: { stopReason: 'cancelled' } })
  }
  if (text.includes('hang')) {
    await new Promise((resolve) => { s.cancel = resolve })
    return send({ id: msg.id, result: { stopReason: 'cancelled' } })
  }
  if (text.startsWith('/mode ')) {
    s.mode = text.slice(6).trim()
    update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: s.mode })
    announce(p.sessionId, s.mode)
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `switched to ${s.mode}` } })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  if (text.startsWith('/')) {
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ran ${text}` } })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  if (text.includes('silent')) return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
  update(p.sessionId, { sessionUpdate: 'plan', entries: [{ content: 'look', status: 'completed' }, { content: 'answer', status: 'pending' }] })
  if (text.includes('tool')) {
    update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run ls', status: 'pending' })
    const id = nextPermission++
    const answer = new Promise((resolve) => waiting.set(id, resolve))
    send({ id, method: 'session/request_permission', params: {
      sessionId: p.sessionId,
      toolCall: { toolCallId: 't1', title: 'Run ls' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    } })
    const result = await answer
    const outcome = result.outcome.outcome === 'selected' ? result.outcome.optionId : 'cancelled'
    update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: outcome === 'yes' ? 'completed' : 'failed' })
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission:${outcome}` } })
    return send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
  update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `turn ${s.turns} mode ${s.mode} images ${images} setModes ${s.setModes ?? 0}` } })
  update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` | ${text.length}` } })
  return send({ id: msg.id, result: { stopReason: 'end_turn' } })
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) {
    waiting.get(msg.id)?.(msg.result)
    waiting.delete(msg.id)
    return
  }
  const p = msg.params ?? {}
  switch (msg.method) {
    case 'initialize':
      return send({ id: msg.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: true } },
        agentInfo: process.argv.includes('--hermes')
          ? { name: 'hermes-glass', title: 'Hermes Glass' }
          : { name: 'fake', title: 'Fake Agent' },
      } })
    case 'session/new': {
      const id = `s${next++}`
      sessions.set(id, { turns: 0, mode: 'a', cancel: null })
      send({ id: msg.id, result: { sessionId: id, modes: {
        currentModeId: 'a',
        availableModes: [{ id: 'a', name: 'Alpha' }, { id: 'hosted:claude', name: 'Claude', description: 'Claude Code' }],
      } } })
      return announce(id, 'a')
    }
    case 'session/set_mode':
      if (process.argv.includes('--slow-mode')) return // Never answers.

      sessions.get(p.sessionId).mode = p.modeId
      sessions.get(p.sessionId).setModes = (sessions.get(p.sessionId).setModes ?? 0) + 1
      send({ id: msg.id, result: {} })
      return announce(p.sessionId, p.modeId)
    case 'session/cancel':
      return sessions.get(p.sessionId)?.cancel?.()
    case 'session/prompt': {
      const s = sessions.get(p.sessionId)
      // ACP v1 leaves a prompt during a running one undefined: treat it as a client bug.
      if (s.busy) return send({ id: msg.id, error: { code: -32000, message: 'overlapping prompt' } })
      s.busy = true
      try {
        return await prompt(msg, p, s)
      } finally {
        s.busy = false
      }
    }
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'no' } })
  }
})
