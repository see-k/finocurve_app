import { afterAll, describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  findCommandDraft,
  isSlashCommand,
  matchCommands,
  parseAcpAgentConfig,
  splitCommand,
  type AcpAgentConfig,
} from '../src/ai/acpConfig'
import {
  choosePermission,
  imageBlocks,
  listAcpCommands,
  parseAcpSessionRef,
  resolveCwd,
  parseAcpCommands,
  planText,
  shutdownAcpAgents,
  streamAcpAgentChat,
  testAcpAgentConnection,
  type AcpStreamOptions,
} from '../src/ai/local/acpAgentChat'
import type { ChatStreamChunk } from '../src/ai/types'

const agentScript = join(__dirname, 'fixtures', 'fakeAcpAgent.mjs')
const command = `"${process.execPath}" "${agentScript}"`
const config = (extra: Partial<AcpAgentConfig> = {}): AcpAgentConfig => ({ command, permissions: 'allow', ...extra })

async function collect(options: Partial<AcpStreamOptions> & { text?: string }): Promise<ChatStreamChunk[]> {
  const chunks: ChatStreamChunk[] = []
  for await (const chunk of streamAcpAgentChat({
    config: config(),
    expertName: 'Atlas',
    messages: [{ role: 'user', content: options.text ?? 'hello' }],
    ...options,
  })) chunks.push(chunk)
  return chunks
}
const answer = (chunks: ChatStreamChunk[]) =>
  chunks.filter((c) => c.type === 'answer').map((c) => (c as { content: string }).content).join('')

afterAll(() => shutdownAcpAgents())

describe('ACP config', () => {
  it('splits command lines without a shell', () => {
    expect(splitCommand('hg-server acp --agent hosted:claude')).toEqual(['hg-server', 'acp', '--agent', 'hosted:claude'])
    expect(splitCommand(`"/Applications/Hermes Glass.app/x" acp 'a b' c\\ d ""`)).toEqual(['/Applications/Hermes Glass.app/x', 'acp', 'a b', 'c d', ''])
    expect(() => splitCommand('"open')).toThrow(/unclosed/)
  })

  it('keeps Windows path separators', () => {
    const windows = { windows: true }
    expect(splitCommand('"C:\\Program Files\\Agent\\agent.exe" acp', windows)).toEqual(['C:\\Program Files\\Agent\\agent.exe', 'acp'])
    expect(splitCommand('C:\\tools\\agent.exe --x \\\\server\\share', windows)).toEqual(['C:\\tools\\agent.exe', '--x', '\\\\server\\share'])
    expect(splitCommand('agent "say \\"hi\\""', windows)).toEqual(['agent', 'say "hi"'])
  })

  it('parses persona fields with ask as the default policy', () => {
    expect(parseAcpAgentConfig({ acpCommand: '  ' })).toBeNull()
    expect(parseAcpAgentConfig({ acpCommand: ' hg-server acp ', acpMode: 'hosted:claude', acpCwd: '' }))
      .toEqual({ command: 'hg-server acp', mode: 'hosted:claude', permissions: 'ask' })
    expect(parseAcpAgentConfig({ acpCommand: 'x', acpPermissions: 'allow' })?.permissions).toBe('allow')
    expect(parseAcpAgentConfig({ acpCommand: 'x', acpPermissions: 'bogus' })?.permissions).toBe('ask')
  })

  it('picks permission options by policy', () => {
    const options = [{ optionId: 'y', kind: 'allow_always' }, { optionId: 'n', kind: 'reject_once' }]
    expect(choosePermission(options, 'allow')).toEqual(options[0])
    expect(choosePermission(options, 'deny')).toEqual(options[1])
    expect(choosePermission(options, 'ask')).toBeNull()
    expect(choosePermission([options[1]!], 'allow')).toBe('cancel')
  })

  it('resolves ~ as the home folder', () => {
    expect(resolveCwd('~')).toBe(homedir())
    expect(resolveCwd(' ~/ ').replace(/\/$/, '')).toBe(homedir())
    expect(resolveCwd('')).toBe(homedir())
  })

  it('reads session references with and without a process', () => {
    const generation = '0b6c1f8e-2f4a-4c1d-9a7e-1234567890ab'
    expect(parseAcpSessionRef(`acp:${generation}:s1:x`)).toEqual({ generation, sessionId: 's1:x' })
    expect(parseAcpSessionRef('s1')).toEqual({ generation: '', sessionId: 's1' })
  })

  it("forwards the user's images past a group chat's request-only prompt", () => {
    const image = { name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' } as never
    const older = { name: 'b.png', mimeType: 'image/png', dataBase64: 'BBBB' } as never
    const messages = [
      { role: 'user' as const, content: 'old', attachments: [older] },
      { role: 'assistant' as const, content: 'hi' },
      { role: 'user' as const, content: 'look', attachments: [image] },
      { role: 'assistant' as const, content: '[Bea]: nice' },
      { role: 'user' as const, content: 'Continue the discussion naturally.' },
    ]
    expect(imageBlocks(messages, false).blocks).toEqual([{ type: 'image', mimeType: 'image/png', data: 'AAAA' }])
    expect(imageBlocks(messages.slice(2), true).blocks.length).toBe(1)
    expect(imageBlocks(messages, true).blocks.length).toBe(2)
  })

  it('renders plans as checklists', () => {
    expect(planText([{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c' }]))
      .toBe('☑ a\n◐ b\n☐ c')
  })
})

describe('streamAcpAgentChat', () => {
  it('tests the connection and lists modes', async () => {
    const result = await testAcpAgentConnection(config())
    expect(result.ok).toBe(true)
    expect(result.agentName).toBe('Fake Agent')
    expect(result.agents?.map((m) => m.id)).toEqual(['a', 'hosted:claude'])
    const wrong = await testAcpAgentConnection(config({ mode: 'nope' }))
    expect(wrong.ok).toBe(false)
  })

  it('reports a missing program', async () => {
    const result = await testAcpAgentConnection(config({ command: 'definitely-not-an-acp-agent-xyz' }))
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/not found/)
  })

  it('streams a reply, selects the mode and continues the session', async () => {
    const first = await collect({ config: config({ mode: 'hosted:claude' }) })
    const session = first.find((c) => c.type === 'session') as { contextId: string }
    expect(session.contextId).toMatch(/^acp:[0-9a-f-]{36}:s\d+$/)
    expect(answer(first)).toMatch(/^turn 1 mode hosted:claude images 0 setModes 1 \| \d+$/)
    expect(first).toContainEqual({ type: 'reasoning', content: 'thinking' })
    expect(first).toContainEqual({ type: 'reasoning', content: 'Plan:\n☑ look\n☐ answer\n' })

    const second = await collect({
      config: config({ mode: 'hosted:claude' }),
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'again' }],
      session: { contextId: session.contextId, newMessageCount: 1 },
    })
    expect(second.find((c) => c.type === 'session')).toEqual({ type: 'session', contextId: session.contextId })
    expect(answer(second)).toMatch(/^turn 2 /)
  })

  it('does not continue a session from an earlier agent process', async () => {
    const cfg = config({ command: `${command} --restart` })
    const first = await collect({ config: cfg })
    const old = (first.find((c) => c.type === 'session') as { contextId: string }).contextId
    shutdownAcpAgents()
    // The restarted agent hands out the same ids again, here to another chat.
    const other = (await collect({ config: cfg })).find((c) => c.type === 'session') as { contextId: string }
    expect(parseAcpSessionRef(other.contextId).sessionId).toBe(parseAcpSessionRef(old).sessionId)
    const resumed = await collect({
      config: cfg,
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'again' }],
      session: { contextId: old, newMessageCount: 1 },
    })
    expect(answer(resumed)).toMatch(/^turn 1 /)
    expect(resumed.find((c) => c.type === 'session')).not.toEqual({ type: 'session', contextId: other.contextId })
  })

  it('sends images as image blocks', async () => {
    const chunks = await collect({
      messages: [{ role: 'user', content: 'look', attachments: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' } as never] }],
    })
    expect(answer(chunks)).toMatch(/images 1/)
  })

  it('answers permission requests by policy', async () => {
    const allowed = await collect({ text: 'tool', config: config({ permissions: 'allow' }) })
    expect(answer(allowed)).toBe('permission:yes')
    expect(allowed).toContainEqual({ type: 'tool_start', toolName: 'Run ls' })
    expect(allowed).toContainEqual({ type: 'tool_end', toolName: 'Run ls', status: 'success' })

    const denied = await collect({ text: 'tool', config: config({ permissions: 'deny' }) })
    expect(answer(denied)).toBe('permission:no')
    expect(denied).toContainEqual({ type: 'tool_end', toolName: 'Run ls', status: 'error' })
  })

  it('declines ask-policy requests no other app can approve', async () => {
    const chunks = await collect({ text: 'tool', config: config({ permissions: 'ask' }) })
    expect(answer(chunks)).toContain('Atlas asked to use a tool (Run ls), and FinoCurve cannot show the approval')
    expect(answer(chunks)).toContain('permission:no')
  })

  it('leaves ask-policy requests to Hermes Glass and withdraws them when stopped', async () => {
    const controller = new AbortController()
    const chunks: ChatStreamChunk[] = []
    const run = (async () => {
      for await (const chunk of streamAcpAgentChat({
        config: config({ command: `${command} --hermes`, permissions: 'ask' }),
        expertName: 'Atlas',
        messages: [{ role: 'user', content: 'tool' }],
        signal: controller.signal,
      })) {
        chunks.push(chunk)
        if (chunk.type === 'answer' && chunk.content.includes('waiting for approval')) controller.abort()
      }
    })()
    await expect(run).rejects.toThrow()
    expect(answer(chunks)).toContain('Atlas is waiting for approval: Run ls')
  })

  it('cancels a running turn', async () => {
    const controller = new AbortController()
    const run = (async () => {
      for await (const chunk of streamAcpAgentChat({
        config: config(),
        expertName: 'Atlas',
        messages: [{ role: 'user', content: 'hang' }],
        signal: controller.signal,
      })) if (chunk.type === 'session') setTimeout(() => controller.abort(), 50)
    })()
    const started = Date.now()
    await expect(run).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(5000)
    // The connection is still usable after a cancel.
    expect(answer(await collect({}))).toMatch(/^turn 1 /)
  })

  it('steers: a prompt right after a cancel waits for the agent to wind down, in the same session', async () => {
    const controller = new AbortController()
    let contextId = ''
    // Stop reading at the first chunk after the abort, as the main process does.
    for await (const chunk of streamAcpAgentChat({
      config: config(),
      expertName: 'Atlas',
      messages: [{ role: 'user', content: 'slowcancel' }],
      signal: controller.signal,
    })) {
      if (chunk.type === 'session') contextId = chunk.contextId
      if (chunk.type === 'answer') {
        controller.abort()
        break
      }
    }
    expect(contextId).not.toBe('')

    const steered = await collect({
      messages: [
        { role: 'user', content: 'start the analysis' },
        { role: 'assistant', content: 'partial work' },
        { role: 'user', content: 'focus on fees instead' },
      ],
      session: { contextId, newMessageCount: 1 },
    })
    // Same session, second turn, and no overlapping-prompt error.
    expect(steered.find((c) => c.type === 'session')).toEqual({ type: 'session', contextId })
    expect(answer(steered)).toMatch(/^turn 2 /)
  })

  it('stops promptly while the session is still being set up', async () => {
    const controller = new AbortController()
    const run = collect({ config: config({ command: `${command} --slow-mode`, mode: 'hosted:claude' }), signal: controller.signal })
    setTimeout(() => controller.abort(), 300)
    const started = Date.now()
    await expect(run).rejects.toThrow(/Aborted/)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('fails when the agent ends without text', async () => {
    await expect(collect({ text: 'silent' })).rejects.toThrow(/without a text reply/)
  })
})

describe('slash commands', () => {
  it('recognizes and completes commands', () => {
    expect(isSlashCommand(' /review tests')).toBe(true)
    expect(isSlashCommand('/')).toBe(false)
    expect(isSlashCommand('a /review')).toBe(false)
    expect(isSlashCommand('/usr/bin is a path')).toBe(true)
    expect(isSlashCommand('//comment')).toBe(false)
    expect(findCommandDraft('/rev', 4)).toEqual({ query: 'rev' })
    expect(findCommandDraft('/review x', 9)).toBeNull()
    expect(findCommandDraft('hi /rev', 7)).toBeNull()
    const commands = [{ name: 'pdf', description: '' }, { name: 'review', description: '' }, { name: 'code-review', description: '' }]
    expect(matchCommands(commands, 'rev').map((c) => c.name)).toEqual(['review', 'code-review'])
    expect(matchCommands(commands, '').length).toBe(3)
  })

  it('cleans advertised commands', () => {
    expect(parseAcpCommands([{ name: '/review', description: 'R', input: { hint: 'focus' } }, { name: '' }, { description: 'x' }, 'bad']))
      .toEqual([{ name: 'review', description: 'R', hint: 'focus' }])
  })

  it("lists the commands of the expert's mode", async () => {
    const plain = await listAcpCommands(config({ command: `${command} --plain` }))
    expect(plain.map((c) => c.name)).toEqual(['review', 'only-a'])
    const claude = await listAcpCommands(config({ command: `${command} --claude`, mode: 'hosted:claude' }))
    expect(claude).toEqual([{ name: 'review', description: 'Review in hosted:claude', hint: 'focus' }, { name: 'only-hosted:claude', description: '' }])
  })

  it('sends a command as typed, even with history to recap', async () => {
    const chunks = await collect({
      config: config({ command: `${command} --raw` }),
      messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: '/review the tests' }],
      groupChat: { participantNames: ['Atlas', 'Bea'] } as never,
    })
    expect(answer(chunks)).toBe('ran /review the tests')
  })

  it('keeps a mode switched inside the conversation', async () => {
    const cfg = config({ command: `${command} --switch`, mode: 'hosted:claude' })
    const first = await collect({ config: cfg })
    const contextId = (first.find((c) => c.type === 'session') as { contextId: string }).contextId
    const resume = (text: string) => collect({ config: cfg, messages: [{ role: 'user', content: text }], session: { contextId, newMessageCount: 1 } })
    expect(answer(await resume('/mode a'))).toBe('switched to a')
    expect(answer(await resume('hello'))).toMatch(/mode a images 0 setModes 1/)
  })

  it("lists the conversation's own session commands", async () => {
    const cfg = config({ command: `${command} --per-session`, mode: 'hosted:claude' })
    const contextOf = (chunks: ChatStreamChunk[]) => (chunks.find((c) => c.type === 'session') as { contextId: string }).contextId
    const switched = contextOf(await collect({ config: cfg }))
    await collect({ config: cfg, messages: [{ role: 'user', content: '/mode a' }], session: { contextId: switched, newMessageCount: 1 } })
    const other = contextOf(await collect({ config: cfg }))
    expect((await listAcpCommands(cfg, switched)).map((c) => c.name)).toContain('only-a')
    expect((await listAcpCommands(cfg, other)).map((c) => c.name)).toContain('only-hosted:claude')
  })
})
