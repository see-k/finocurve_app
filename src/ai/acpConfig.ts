/**
 * ACP (Agent Client Protocol) expert configuration. Safe to import from the
 * renderer: the process-spawning client lives in `local/acpAgentChat.ts`,
 * which only the Electron main process loads.
 *
 * An ACP expert is any agent FinoCurve can start as a local process and talk
 * to over stdio with JSON-RPC (https://agentclientprotocol.com). For Hermes
 * Glass that is `hg-server acp`, which reaches every agent Hermes Glass routes
 * to (Claude Code, Codex, Hermes, OpenClaw…) and lists them as modes.
 */

export const ACP_MODEL_LABEL = 'ACP agent'

/** What happens when the agent asks permission to run a tool. */
export type AcpPermissionPolicy = 'ask' | 'allow' | 'deny'

export interface AcpAgentConfig {
  /** The command line that starts the agent in ACP mode, e.g. `hg-server acp`. */
  command: string
  /** Working folder for the agent. Empty means the user's home folder. */
  cwd?: string
  /** Session mode to select. Hermes Glass lists its agents as modes (e.g. `hosted:claude`). */
  mode?: string
  permissions: AcpPermissionPolicy
}

/** Commands for well-known ACP agents, offered as suggestions. */
export const ACP_COMMAND_EXAMPLES = [
  'hg-server acp',
  'npx -y @zed-industries/claude-code-acp',
  'npx -y @zed-industries/codex-acp',
  'gemini --experimental-acp',
  'goose acp',
] as const

export function isAcpPermissionPolicy(value: unknown): value is AcpPermissionPolicy {
  return value === 'ask' || value === 'allow' || value === 'deny'
}

export function parseAcpAgentConfig(persona: {
  acpCommand?: string
  acpCwd?: string
  acpMode?: string
  acpPermissions?: string
} | undefined): AcpAgentConfig | null {
  const command = persona?.acpCommand?.trim() || ''
  if (!command) return null
  const cwd = persona?.acpCwd?.trim()
  const mode = persona?.acpMode?.trim()
  return {
    command,
    ...(cwd ? { cwd } : {}),
    ...(mode ? { mode } : {}),
    permissions: isAcpPermissionPolicy(persona?.acpPermissions) ? persona.acpPermissions : 'ask',
  }
}

/**
 * A command line split into words: whitespace separates them, single and
 * double quotes group them, a backslash escapes the next character. No shell
 * is involved, so nothing else is special.
 *
 * With `windows`, backslashes are path separators: one escapes only a double
 * quote, so `"C:\Program Files\agent.exe"` stays intact.
 */
export function splitCommand(line: string, { windows = false }: { windows?: boolean } = {}): string[] {
  const escapes = (next: string | undefined) => next !== undefined && (!windows || next === '"')
  const words: string[] = []
  let word = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && escapes(line[i + 1])) word += line[++i]
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      inWord = true
    } else if (c === '\\' && escapes(line[i + 1])) {
      word += line[++i]
      inWord = true
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word)
      word = ''
      inWord = false
    } else {
      word += c
      inWord = true
    }
  }
  if (quote) throw new Error("The agent's command has an unclosed quote.")
  if (inWord) words.push(word)
  return words
}

/** A slash command the agent offers (ACP `available_commands_update`). */
export interface AcpCommand {
  name: string
  description: string
  /** What to type after the name, when it takes input. */
  hint?: string
}

/** Text that is a slash command: `/name`, optionally followed by input. */
export function isSlashCommand(text: string): boolean {
  return /^\/[^\s/]/.test(text.trim())
}

/**
 * The command being typed: the caret is still in the first word of a
 * message that starts with `/`. Returns what follows the slash so far.
 */
export function findCommandDraft(value: string, caret: number): { query: string } | null {
  const match = /^\/(\S*)$/.exec(value.slice(0, caret))
  return match ? { query: match[1]! } : null
}

/** Commands whose name contains the query, the ones starting with it first. */
export function matchCommands(commands: readonly AcpCommand[], query: string, limit = 50): AcpCommand[] {
  const q = query.toLowerCase()
  const starts = commands.filter((c) => c.name.toLowerCase().startsWith(q))
  const contains = commands.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q))
  return [...starts, ...contains].slice(0, limit)
}
