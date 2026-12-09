/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_VERSION: string
  readonly VITE_FINOCURVE_SERVICE_URL?: string
}

declare module '*.json' {
  const value: unknown
  export default value
}

interface AIConfigFromMain {
  provider: 'ollama' | 'bedrock' | 'azure'
  model: string
  ollamaBaseUrl?: string
  bedrockRegion?: string
  bedrockAccessKeyId?: string
  bedrockSecretKey?: string
  azureEndpoint?: string
  azureApiKey?: string
  azureDeployment?: string
  routerProvider?: 'default' | 'ollama'
  routerModel?: string
  routerOllamaBaseUrl?: string
  routerShowProvider?: boolean
  routerVerbose?: boolean
  agentShowProvider?: boolean
  secretStorageEncryptionAvailable?: boolean
  secretStorageWarning?: string
  a2aEnabled: boolean
}

interface CoreDataRecordFromMain {
  storageKey: string
  value: string | null
  revision: number
  kind: 'portfolio' | 'agents' | 'conversations' | 'assistant_chat'
  checksum: string | null
  deleted: boolean
  validationStatus: 'valid' | 'invalid' | 'deleted'
  validationError?: string
  updatedAt: string
}

type AIConfigPayload = Omit<
  AIConfigFromMain,
  'secretStorageEncryptionAvailable' | 'secretStorageWarning'
>

interface ElectronAPI {
  platform: string
  versions: {
    node: string
    chrome: string
    electron: string
  }
  send: (channel: string, data: unknown) => void
  receive: (channel: string, func: (...args: unknown[]) => void) => void
  enterpriseCheck?: (payload: { url?: string }) => Promise<{
    /** Reachable AND authorized — the only state in which enterprise mode is live. */
    available: boolean
    reachable?: boolean
    authorized?: boolean
    status?: number
    error?: string
  }>
  enterpriseRequest?: <T>(payload: { path: string; refresh?: boolean; method?: 'GET' | 'POST' }) => Promise<{ ok: boolean; status?: number; data?: T; error?: string }>
  enterpriseGetUrl?: () => Promise<{ url: string }>
  enterpriseSetUrl?: (payload: { url: string }) => Promise<{ ok: boolean; url?: string; error?: string }>
  /** Returns only whether a token is stored and a masked hint — never the token. */
  enterpriseGetToken?: () => Promise<{ configured: boolean; hint: string }>
  enterpriseSetToken?: (payload: { token: string }) => Promise<{ ok: boolean; configured?: boolean; hint?: string; error?: string }>
  // S3 cloud storage (user-owned bucket)
  s3SaveCredentials?: (payload: { bucket: string; region: string; accessKeyId: string; secret: string }) => Promise<{ ok: boolean }>
  s3ClearCredentials?: () => Promise<{ ok: boolean }>
  s3HasCredentials?: () => Promise<boolean>
  s3Upload?: (payload: { key: string; buffer: number[]; contentType?: string }) => Promise<{ ok: boolean }>
  s3List?: (payload: { prefix: string }) => Promise<{ items: { key: string; size: number; lastModified: string }[] }>
  s3GetDownloadUrl?: (payload: { key: string }) => Promise<{ url: string }>
  s3GetFileBuffer?: (payload: { key: string }) => Promise<{ buffer: number[]; contentType?: string }>
  s3Delete?: (payload: { key: string }) => Promise<{ ok: boolean }>
  // Local storage (device directory)
  localStorageChooseDirectory?: () => Promise<{ path: string | null }>
  localStorageGetPath?: () => Promise<{ path: string | null }>
  localStorageClearPath?: () => Promise<{ ok: boolean }>
  localStorageHasPath?: () => Promise<boolean>
  localStorageSaveFile?: (payload: { key: string; buffer: number[] }) => Promise<{ ok: boolean }>
  localStorageList?: (payload: { prefix: string }) => Promise<{ items: { key: string; size: number; lastModified: string }[] }>
  localStorageOpenFile?: (payload: { key: string }) => Promise<{ ok: boolean }>
  localStorageOpenFolder?: (payload: { prefix: string }) => Promise<{ ok: boolean }>
  localStorageReadFile?: (payload: { key: string }) => Promise<{ base64: string }>
  localStorageDeleteFile?: (payload: { key: string }) => Promise<{ ok: boolean }>
  localStorageOpenDocumentsFolder?: () => Promise<
    { ok: true } | { ok: false; error?: 'not_configured'; message?: string }
  >
  coreDataBootstrap?: (payload: {
    records: Array<{ storageKey: string; value: string | null; revision: number }>
  }) => Promise<{
    records: CoreDataRecordFromMain[]
    importedCount: number
    verifiedCount: number
    backupPath?: string
  }>
  coreDataWrite?: (payload: {
    storageKey: string
    value: string | null
    revision: number
  }) => Promise<CoreDataRecordFromMain>
  // Portfolio sync (for A2A / main process)
  portfolioSync?: (payload: import('./ai/types').PortfolioContext | null) => Promise<{ ok: boolean }>
  // AI
  aiConfigGet?: () => Promise<AIConfigFromMain>
  aiConfigSave?: (payload: AIConfigPayload) => Promise<{
    ok: boolean
    secretsPersisted?: boolean
    warning?: string
  }>
  aiCheckOllama?: () => Promise<{ ok: boolean; error?: string }>
  aiCheckConnection?: () => Promise<{ ok: boolean; error?: string; modelCount?: number }>
  aiOllamaListModels?: (baseUrl?: string) => Promise<{ models: string[]; error?: string }>
  aiTestConnection?: (payload: {
    provider: 'ollama' | 'bedrock' | 'azure' | 'slack' | 'a2a' | 'acp'
    model?: string
    ollamaBaseUrl?: string
    bedrockRegion?: string
    bedrockAccessKeyId?: string
    bedrockSecretKey?: string
    azureEndpoint?: string
    azureApiKey?: string
    azureDeployment?: string
    slackUserToken?: string
    slackBotUserId?: string
    slackDmChannel?: string
    a2aUrl?: string
    a2aToken?: string
    a2aAgentId?: string
    acpCommand?: string
    acpCwd?: string
    acpMode?: string
  }) => Promise<{
    ok: boolean
    error?: string
    modelCount?: number
    dmChannel?: string
    agentName?: string
    agents?: { id: string; name: string; description?: string }[]
  }>
  /** The slash commands an ACP expert's agent offers, in the conversation's session when given. */
  aiAcpCommands?: (payload: { acpCommand?: string; acpCwd?: string; acpMode?: string; sessionId?: string }) => Promise<{
    ok: boolean
    error?: string
    commands: { name: string; description: string; hint?: string }[]
  }>
  aiGenerateInsights?: (payload: { documents: { key: string; fileName: string; source: 'cloud' | 'local' }[]; portfolioContext?: unknown }) => Promise<{ insights: { documentKey: string; documentName: string; summary: string; riskRelevantPoints: string[]; recommendations: string[] }[] }>
  aiChatStream?: (payload: {
    messages: {
      role: string
      content: string
      attachments?: { name: string; mimeType: string; dataBase64: string }[]
    }[]
    context: unknown
    /** Distinct ids stream concurrently; chunks for this request carry the same id. */
    streamId?: string
  }) => Promise<{
    text: string
    reasoning?: string
    followUps?: { label: string; prompt: string }[]
    sourceUrl?: string
    /** A2A experts: the remote session this reply belongs to. */
    a2aContextId?: string
    aborted?: boolean
  }>
  /** Cancels one stream by id, or every stream of this window when no id is given. */
  aiChatCancel?: (payload?: { streamId?: string }) => Promise<{ ok: boolean }>
  onAiChatChunk?: (
    callback: (
      chunk: (
        | { type: 'reasoning' | 'answer'; content: string }
        | { type: 'tool_start'; toolName: string }
        | { type: 'tool_end'; toolName: string; status: 'success' | 'error' }
        | { type: 'follow_ups'; items: { label: string; prompt: string }[] }
        | { type: 'source'; url: string; label?: string }
      ) & { streamId?: string }
    ) => void
  ) => () => void
  onAppBrowserRemoteIndicator?: (
    callback: (payload: { phase: 'start' | 'end'; toolName: string }) => void
  ) => () => void
  aiGenerateAdvancedAnalysis?: (payload: {
    riskSummary: string
    portfolioSummary: string
    document?: { key: string; fileName: string; source: 'cloud' | 'local' }
  }) => Promise<{ sections: { title: string; content: string }[] }>
  priceHistorical?: (payload: {
    assets: { symbol: string; quantity: number; type: string; currentValue: number }[]
    period: '1D' | '1W' | '1M' | '1Y'
    otherAssetsValue: number
  }) => Promise<{
    data: { date: string; value: number }[]
    provenance: import('./types').FinancialValueProvenance | null
    error: string | null
  }>
  priceSearch?: (payload: { query: string }) => Promise<{
    results: Array<{
      symbol: string; name: string; type: string; price: number; sector: string
      priceSource: string; priceAsOf: string; isLive: true
    }>
    error: string | null
  }>
  congressSenate?: (payload?: { page?: number; limit?: number }) => Promise<{ data: Record<string, unknown>[]; error: string | null }>
  congressHouse?: (payload?: { page?: number; limit?: number }) => Promise<{ data: Record<string, unknown>[]; error: string | null }>
  congressCacheGet?: () => Promise<{ data: { senate: Record<string, unknown>[]; house: Record<string, unknown>[]; senateFetchedAt?: string; houseFetchedAt?: string }; error: string | null }>
  congressPullLatest?: () => Promise<{ data: { senate: Record<string, unknown>[]; house: Record<string, unknown>[]; senateFetchedAt?: string; houseFetchedAt?: string }; error: string | null }>
  pluginsFmpIsConfigured?: () => Promise<{ configured: boolean }>
  pluginsSettingsGet?: () => Promise<{ fmpApiKey: string }>
  pluginsSettingsSave?: (payload: { fmpApiKey: string }) => Promise<{ ok: boolean }>
  secSubmissions?: (payload: { tickerOrCik: string }) => Promise<{ data: unknown; error: string | null }>
  secCompanyFacts?: (payload: { tickerOrCik: string }) => Promise<{ data: unknown; error: string | null }>
  secFilingContent?: (payload: {
    tickerOrCik: string
    accessionNumber: string
  }) => Promise<{ content: string | null; error: string | null }>
  trackerGetState?: () => Promise<TrackerStatePayload>
  trackerAppendNetWorth?: (payload: {
    amount: number
    recordedAt?: string
    note?: string | null
    source: 'manual' | 'ai'
  }) => Promise<{ entry: TrackerNetWorthEntryPayload }>
  trackerDeleteNetWorth?: (id: string) => Promise<{ ok: boolean }>
  trackerUpdateNetWorth?: (payload: {
    id: string
    amount: number
    note?: string | null
    recordedAt: string
  }) => Promise<{ entry: TrackerNetWorthEntryPayload | null }>
  trackerCreateGoal?: (payload: {
    title: string
    targetAmount: number
    targetDate?: string | null
    progressSource: 'net_worth' | 'portfolio_balance' | 'debt_loans' | 'risk_score'
    baselineAmount: number
  }) => Promise<{ goal: TrackerGoalPayload }>
  trackerUpdateGoal?: (payload: {
    id: string
    title: string
    targetAmount: number
    targetDate: string | null
    progressSource: 'net_worth' | 'portfolio_balance' | 'debt_loans' | 'risk_score'
    baselineAmount: number
  }) => Promise<{ goal: TrackerGoalPayload | null }>
  trackerDeleteGoal?: (id: string) => Promise<{ ok: boolean }>
  trackerSetS3Options?: (opts: { autoBackup: boolean; autoSync: boolean }) => Promise<{ ok: boolean }>
  trackerBackupNow?: () => Promise<{ ok: boolean; error?: string }>
  trackerSyncNow?: () => Promise<{ ok: boolean; reason?: string }>
  trackerRunStartupSync?: () => Promise<{ ok: boolean; reason?: string }>
  trackerArchiveForEmail?: (email: string) => Promise<{ ok: boolean }>
  trackerHasArchiveForEmail?: (email: string) => Promise<{ ok: boolean; hasArchive: boolean }>
  trackerRestoreForEmail?: (email: string) => Promise<{ ok: boolean }>
  trackerClearActive?: () => Promise<{ ok: boolean }>
  trackerRemoveArchiveForEmail?: (email: string) => Promise<{ ok: boolean }>
}

interface TrackerNetWorthEntryPayload {
  id: string
  amount: number
  recordedAt: string
  source: 'manual' | 'ai'
  note: string | null
}

interface TrackerGoalPayload {
  id: string
  title: string
  targetAmount: number
  baselineAmount: number
  createdAt: string
  targetDate: string | null
  progressSource: 'net_worth' | 'portfolio_balance' | 'debt_loans' | 'risk_score'
}

interface TrackerStatePayload {
  netWorthEntries: TrackerNetWorthEntryPayload[]
  goals: TrackerGoalPayload[]
  latestNetWorth: number | null
  sync: {
    lastPushedAt: string | null
    lastPulledAt: string | null
    lastRemoteUpdatedAt: string | null
    lastLocalMutationAt: string | null
    lastBackupError: string | null
    lastSyncError: string | null
    s3Options: { autoBackup: boolean; autoSync: boolean }
  }
}

interface MCPServerDefinition {
  name: string
  command: string
  args: string[]
  env?: Record<string, string>
}

interface MCPServerStatusInfo {
  name: string
  status: 'running' | 'stopped' | 'error'
  pid?: number
  error?: string
}

interface Window {
  electronAPI: ElectronAPI
  mcpAPI?: {
    selectConfigFile: () => Promise<{ path: string | null; error?: string }>
    getConfigPath: () => Promise<{ path: string | null }>
    clearConfigPath: () => Promise<{ ok: boolean }>
    loadServers: () => Promise<{ servers: MCPServerDefinition[]; error?: string }>
    startServers: () => Promise<{ ok: boolean; error?: string; statuses?: MCPServerStatusInfo[] }>
    stopServers: () => Promise<{ ok: boolean }>
    getStatus: () => Promise<{ running: boolean; servers: MCPServerStatusInfo[] }>
    listTools: () => Promise<{
      tools: { serverName: string; name: string; description?: string }[]
    }>
    getSettings: () => Promise<{ configFilePath: string | null; autoStart: boolean }>
    updateSettings: (settings: { autoStart?: boolean }) => Promise<{ ok: boolean; error?: string }>
  }
  a2aAPI?: {
    start: (options?: { port?: number }) => Promise<{ success: boolean; port?: number; url?: string; wellKnownUrl?: string; error?: string }>
    stop: () => Promise<{ success: boolean; error?: string }>
    getStatus: () => Promise<{ success: boolean; data?: { running: boolean; port: number; url: string | null; wellKnownUrl: string | null }; error?: string }>
    getSettings: () => Promise<{ success: boolean; data?: { port: number; autoStart: boolean }; error?: string }>
    updateSettings: (settings: { port?: number; autoStart?: boolean }) => Promise<{ success: boolean; error?: string }>
    onVerbose?: (callback: (event: { type: string; timestamp: string; data: Record<string, unknown> }) => void) => () => void
  }
}
