export interface Agent {
  id: string
  /** Display name for the agent, e.g. "Portfolio Analyst" */
  name: string
  /** Short one-line description shown in list views */
  description?: string
  /** Searchable professional specialties shown on expert cards and used by routing. */
  specialties?: string[]
  /** Inactive experts remain saved but cannot be added to or respond in chats. Defaults to true. */
  isActive?: boolean
  /** System prompt that defines the agent's behavior/persona */
  systemPrompt: string
  /** Data URL for the agent's avatar image, if any */
  image?: string
  /** Optional AI provider override; falls back to the global AI config when unset */
  provider?: 'ollama' | 'bedrock' | 'azure' | 'slack' | 'a2a' | 'acp'
  /** Optional model override; falls back to the global AI configuration. Slack experts store a display label. */
  model?: string
  /** Optional per-agent connection overrides. Unset values inherit the global AI configuration. */
  ollamaBaseUrl?: string
  bedrockRegion?: string
  bedrockAccessKeyId?: string
  bedrockSecretKey?: string
  azureEndpoint?: string
  azureApiKey?: string
  /** Slack user token (`xoxp-`) used to DM the wrapped bot as you. */
  slackUserToken?: string
  /** Slack bot user id to mention (e.g. `U0C1KK1S53L`). */
  slackBotUserId?: string
  /** Optional existing DM channel id with the bot (`D…`). Opened automatically when omitted. */
  slackDmChannel?: string
  /** A2A server base URL, agent card URL, or JSON-RPC endpoint (e.g. Hermes Glass `http://127.0.0.1:47821`). */
  a2aUrl?: string
  /** Bearer token for the A2A server, when it requires one. */
  a2aToken?: string
  /** Agent selected on a multi-agent A2A gateway, sent as message metadata (e.g. `profile:atlas`). */
  a2aAgentId?: string
  /** ACP agent: the command FinoCurve starts, e.g. `hg-server acp` (Hermes Glass) or `npx -y @zed-industries/claude-code-acp`. */
  acpCommand?: string
  /** ACP agent: its working folder. Empty means the home folder. */
  acpCwd?: string
  /** ACP agent: session mode to select. Hermes Glass lists its agents as modes (e.g. `hosted:claude`). */
  acpMode?: string
  /** ACP agent: how its tool permission requests are answered. Defaults to ask (in the agent's own app). */
  acpPermissions?: 'ask' | 'allow' | 'deny'
  /** Which tools this expert may discover and invoke. Older profiles default to all. */
  toolAccess?: 'all' | 'selected' | 'none'
  /** Tool allowlist used when toolAccess is selected. */
  enabledToolNames?: string[]
  /**
   * Optional per-tool result caps (e.g. Enterprise max transactions).
   * Keys are tool names; omitted tools use catalog defaults.
   */
  toolLimits?: Record<string, number>
  /**
   * True for the app's built-in default assistant (the one that powers the floating chat bubble).
   * There is always exactly one default agent; it is editable but cannot be deleted or deactivated.
   */
  isDefault?: boolean
  createdAt: string
  updatedAt: string
}

export type AgentInput = Pick<Agent, 'name' | 'systemPrompt'> &
  Partial<Pick<
    Agent,
    | 'description'
    | 'specialties'
    | 'isActive'
    | 'image'
    | 'provider'
    | 'model'
    | 'ollamaBaseUrl'
    | 'bedrockRegion'
    | 'bedrockAccessKeyId'
    | 'bedrockSecretKey'
    | 'azureEndpoint'
    | 'azureApiKey'
    | 'slackUserToken'
    | 'slackBotUserId'
    | 'slackDmChannel'
    | 'a2aUrl'
    | 'a2aToken'
    | 'a2aAgentId'
    | 'acpCommand'
    | 'acpCwd'
    | 'acpMode'
    | 'acpPermissions'
    | 'toolAccess'
    | 'enabledToolNames'
    | 'toolLimits'
  >>

/** Stable id of the built-in default assistant that powers the floating chat bubble. */
export const DEFAULT_AGENT_ID = 'agent-default'

export function isAgentActive(agent: Agent): boolean {
  return agent.isActive !== false
}

export function isDefaultAgent(agent: Agent): boolean {
  return agent.isDefault === true || agent.id === DEFAULT_AGENT_ID
}

/**
 * Factory for the built-in default assistant. Seeded automatically so the app always has at least
 * one agent. Its persona layers on top of the base FinoCurve assistant prompt in LocalAIService,
 * so editing it customizes the floating-bubble assistant while keeping its full toolset.
 */
export function createDefaultAgent(): Agent {
  const now = new Date().toISOString()
  return {
    id: DEFAULT_AGENT_ID,
    name: 'FinoCurve Assistant',
    description: 'Your built-in financial copilot',
    specialties: ['Portfolio', 'Risk', 'Research'],
    isActive: true,
    isDefault: true,
    systemPrompt:
      'You are the FinoCurve Assistant, the built-in AI copilot for the FinoCurve app. Help the user ' +
      'understand and act on their finances: portfolio holdings and performance, risk metrics, uploaded ' +
      'documents, congressional trading disclosures, SEC filings, and generated reports. You can also ' +
      'navigate the app on the user\'s behalf. Be clear, concise, and practical, and always ground answers ' +
      'in the user\'s FinoCurve data using the available tools.',
    toolAccess: 'all',
    createdAt: now,
    updatedAt: now,
  }
}

export function isSlackAgent(agent: Pick<Agent, 'provider'>): boolean {
  return agent.provider === 'slack'
}

export function isA2AAgent(agent: Pick<Agent, 'provider'>): boolean {
  return agent.provider === 'a2a'
}

export function isAcpAgent(agent: Pick<Agent, 'provider'>): boolean {
  return agent.provider === 'acp'
}

/**
 * Experts that wrap an agent running elsewhere (a Slack bot, an A2A agent, or an ACP agent
 * FinoCurve starts locally). The wrapped agent keeps its own model, tools, and instructions;
 * FinoCurve only relays the conversation.
 */
export function isRemoteAgent(agent: Pick<Agent, 'provider'>): boolean {
  return isSlackAgent(agent) || isA2AAgent(agent) || isAcpAgent(agent)
}

export function getAgentToolCount(agent: Agent, availableToolCount: number): number {
  if (isRemoteAgent(agent) || agent.toolAccess === 'none') return 0
  if (agent.toolAccess === 'selected') return Math.min(agent.enabledToolNames?.length ?? 0, availableToolCount)
  return availableToolCount
}
