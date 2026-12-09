import { contextBridge, ipcRenderer } from 'electron'
import type { PortfolioContext } from '../src/ai/types'

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  versions: {
    node: process.versions.node,
    chrome: process.versions.chrome,
    electron: process.versions.electron,
  },
  send: (channel: string, data: unknown) => {
    const validChannels = ['toMain']
    if (validChannels.includes(channel)) {
      ipcRenderer.send(channel, data)
    }
  },
  receive: (channel: string, func: (...args: unknown[]) => void) => {
    const validChannels = ['fromMain']
    if (validChannels.includes(channel)) {
      ipcRenderer.on(channel, (_event, ...args) => func(...args))
    }
  },
  enterpriseCheck: (payload: { url?: string }) => ipcRenderer.invoke('enterprise-check', payload),
  enterpriseRequest: (payload: { path: string; refresh?: boolean; method?: 'GET' | 'POST' }) => ipcRenderer.invoke('enterprise-request', payload),
  enterpriseGetUrl: () => ipcRenderer.invoke('enterprise-get-url'),
  enterpriseSetUrl: (payload: { url: string }) => ipcRenderer.invoke('enterprise-set-url', payload),
  enterpriseGetToken: () => ipcRenderer.invoke('enterprise-get-token'),
  enterpriseSetToken: (payload: { token: string }) => ipcRenderer.invoke('enterprise-set-token', payload),
  s3SaveCredentials: (payload: { bucket: string; region: string; accessKeyId: string; secret: string }) =>
    ipcRenderer.invoke('s3-save-credentials', payload),
  s3ClearCredentials: () => ipcRenderer.invoke('s3-clear-credentials'),
  s3HasCredentials: () => ipcRenderer.invoke('s3-has-credentials'),
  s3Upload: (payload: { key: string; buffer: number[]; contentType?: string }) =>
    ipcRenderer.invoke('s3-upload', payload),
  s3List: (payload: { prefix: string }) => ipcRenderer.invoke('s3-list', payload),
  s3GetDownloadUrl: (payload: { key: string }) => ipcRenderer.invoke('s3-get-download-url', payload),
  s3GetFileBuffer: (payload: { key: string }) => ipcRenderer.invoke('s3-get-file-buffer', payload),
  s3Delete: (payload: { key: string }) => ipcRenderer.invoke('s3-delete', payload),
  // Local storage (device directory)
  localStorageChooseDirectory: () => ipcRenderer.invoke('local-storage-choose-directory'),
  localStorageGetPath: () => ipcRenderer.invoke('local-storage-get-path'),
  localStorageClearPath: () => ipcRenderer.invoke('local-storage-clear-path'),
  localStorageHasPath: () => ipcRenderer.invoke('local-storage-has-path'),
  localStorageSaveFile: (payload: { key: string; buffer: number[] }) =>
    ipcRenderer.invoke('local-storage-save-file', payload),
  localStorageList: (payload: { prefix: string }) => ipcRenderer.invoke('local-storage-list', payload),
  localStorageOpenFile: (payload: { key: string }) => ipcRenderer.invoke('local-storage-open-file', payload),
  localStorageOpenFolder: (payload: { prefix: string }) => ipcRenderer.invoke('local-storage-open-folder', payload),
  localStorageReadFile: (payload: { key: string }) => ipcRenderer.invoke('local-storage-read-file', payload),
  localStorageDeleteFile: (payload: { key: string }) => ipcRenderer.invoke('local-storage-delete-file', payload),
  localStorageOpenDocumentsFolder: () => ipcRenderer.invoke('local-storage-open-documents-folder'),
  // Versioned SQLite core-data repository. localStorage remains a compatibility cache.
  coreDataBootstrap: (payload: { records: unknown[] }) =>
    ipcRenderer.invoke('core-data-bootstrap', payload),
  coreDataWrite: (payload: { storageKey: string; value: string | null; revision: number }) =>
    ipcRenderer.invoke('core-data-write', payload),
  portfolioSync: (payload: PortfolioContext | null) => ipcRenderer.invoke('portfolio-sync', payload),
  aiConfigGet: () => ipcRenderer.invoke('ai-config-get'),
  aiConfigSave: (payload: unknown) => ipcRenderer.invoke('ai-config-save', payload),
  aiCheckOllama: () => ipcRenderer.invoke('ai-check-ollama'),
  aiCheckConnection: () => ipcRenderer.invoke('ai-check-connection'),
  aiOllamaListModels: (baseUrl?: string) => ipcRenderer.invoke('ai-ollama-list-models', baseUrl),
  aiTestConnection: (payload: {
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
  }) => ipcRenderer.invoke('ai-test-connection', payload),
  aiAcpCommands: (payload: { acpCommand?: string; acpCwd?: string; acpMode?: string; sessionId?: string }) =>
    ipcRenderer.invoke('ai-acp-commands', payload),
  aiGenerateInsights: (payload: { documents: unknown[]; portfolioContext?: unknown }) =>
    ipcRenderer.invoke('ai-generate-insights', payload),
  aiChatStream: (payload: { messages: unknown[]; context: unknown; streamId?: string }) =>
    ipcRenderer.invoke('ai-chat-stream', payload),
  aiChatCancel: (payload?: { streamId?: string }) => ipcRenderer.invoke('ai-chat-cancel', payload),
  onAiChatChunk: (
    callback: (
      chunk: (
        | { type: 'reasoning' | 'answer'; content: string }
        | { type: 'follow_ups'; items: { label: string; prompt: string }[] }
        | { type: 'source'; url: string; label?: string }
      ) & { streamId?: string }
    ) => void
  ) => {
    const handler = (
      _: unknown,
      chunk: (
        | { type: 'reasoning' | 'answer'; content: string }
        | { type: 'follow_ups'; items: { label: string; prompt: string }[] }
        | { type: 'source'; url: string; label?: string }
      ) & { streamId?: string }
    ) => callback(chunk)
    ipcRenderer.on('ai-chat-chunk', handler)
    return () => ipcRenderer.removeListener('ai-chat-chunk', handler)
  },
  onAppBrowserRemoteIndicator: (
    callback: (payload: { phase: 'start' | 'end'; toolName: string }) => void
  ) => {
    const channel = 'app-browser-remote-indicator'
    const handler = (_: unknown, payload: { phase: 'start' | 'end'; toolName: string }) =>
      callback(payload)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
  },
  aiGenerateAdvancedAnalysis: (payload: {
    riskSummary: string
    portfolioSummary: string
    document?: { key: string; fileName: string; source: 'cloud' | 'local' }
  }) => ipcRenderer.invoke('ai-generate-advanced-analysis', payload),
  priceHistorical: (payload: {
    assets: { symbol: string; quantity: number; type: string; currentValue: number }[]
    period: '1D' | '1W' | '1M' | '1Y'
    otherAssetsValue: number
  }) => ipcRenderer.invoke('price-historical', payload),
  priceSearch: (payload: { query: string }) =>
    ipcRenderer.invoke('price-search', payload),
  congressSenate: (payload?: { page?: number; limit?: number }) =>
    ipcRenderer.invoke('congress-senate', payload ?? {}),
  congressHouse: (payload?: { page?: number; limit?: number }) =>
    ipcRenderer.invoke('congress-house', payload ?? {}),
  congressCacheGet: () => ipcRenderer.invoke('congress-cache-get'),
  congressPullLatest: () =>
    ipcRenderer.invoke('congress-pull-latest'),
  pluginsFmpIsConfigured: () => ipcRenderer.invoke('plugins-fmp-is-configured'),
  pluginsSettingsGet: () => ipcRenderer.invoke('plugins-settings-get'),
  pluginsSettingsSave: (payload: { fmpApiKey: string }) =>
    ipcRenderer.invoke('plugins-settings-save', payload),
  secSubmissions: (payload: { tickerOrCik: string }) =>
    ipcRenderer.invoke('sec-submissions', payload),
  secCompanyFacts: (payload: { tickerOrCik: string }) =>
    ipcRenderer.invoke('sec-company-facts', payload),
  secFilingContent: (payload: { tickerOrCik: string; accessionNumber: string }) =>
    ipcRenderer.invoke('sec-filing-content', payload),
  // Tracker (net worth + goals, SQLite in main)
  trackerGetState: () => ipcRenderer.invoke('tracker-get-state'),
  trackerAppendNetWorth: (payload: {
    amount: number
    recordedAt?: string
    note?: string | null
    source: 'manual' | 'ai'
  }) => ipcRenderer.invoke('tracker-append-net-worth', payload),
  trackerDeleteNetWorth: (id: string) => ipcRenderer.invoke('tracker-delete-net-worth', id),
  trackerUpdateNetWorth: (payload: {
    id: string
    amount: number
    note?: string | null
    recordedAt: string
  }) => ipcRenderer.invoke('tracker-update-net-worth', payload),
  trackerCreateGoal: (payload: {
    title: string
    targetAmount: number
    targetDate?: string | null
    progressSource: 'net_worth' | 'portfolio_balance' | 'debt_loans' | 'risk_score'
    baselineAmount: number
  }) => ipcRenderer.invoke('tracker-create-goal', payload),
  trackerUpdateGoal: (payload: {
    id: string
    title: string
    targetAmount: number
    targetDate: string | null
    progressSource: 'net_worth' | 'portfolio_balance' | 'debt_loans' | 'risk_score'
    baselineAmount: number
  }) => ipcRenderer.invoke('tracker-update-goal', payload),
  trackerDeleteGoal: (id: string) => ipcRenderer.invoke('tracker-delete-goal', id),
  trackerSetS3Options: (opts: { autoBackup: boolean; autoSync: boolean }) =>
    ipcRenderer.invoke('tracker-set-s3-options', opts),
  trackerBackupNow: () => ipcRenderer.invoke('tracker-backup-now'),
  trackerSyncNow: () => ipcRenderer.invoke('tracker-sync-now'),
  trackerRunStartupSync: () => ipcRenderer.invoke('tracker-run-startup-sync'),
  trackerArchiveForEmail: (email: string) => ipcRenderer.invoke('tracker-archive-for-email', email),
  trackerHasArchiveForEmail: (email: string) =>
    ipcRenderer.invoke('tracker-has-archive-for-email', email),
  trackerRestoreForEmail: (email: string) => ipcRenderer.invoke('tracker-restore-for-email', email),
  trackerClearActive: () => ipcRenderer.invoke('tracker-clear-active'),
  trackerRemoveArchiveForEmail: (email: string) =>
    ipcRenderer.invoke('tracker-remove-archive-for-email', email),
})

// Expose MCP API for Model Context Protocol server management
contextBridge.exposeInMainWorld('mcpAPI', {
  selectConfigFile: () => ipcRenderer.invoke('mcp:select-config-file'),
  getConfigPath: () => ipcRenderer.invoke('mcp:get-config-path'),
  clearConfigPath: () => ipcRenderer.invoke('mcp:clear-config-path'),
  loadServers: () => ipcRenderer.invoke('mcp:load-servers'),
  startServers: () => ipcRenderer.invoke('mcp:start-servers'),
  stopServers: () => ipcRenderer.invoke('mcp:stop-servers'),
  getStatus: () => ipcRenderer.invoke('mcp:get-status'),
  listTools: () => ipcRenderer.invoke('mcp:list-tools'),
  getSettings: () => ipcRenderer.invoke('mcp:get-settings'),
  updateSettings: (settings: { autoStart?: boolean }) => ipcRenderer.invoke('mcp:update-settings', settings),
})

// Expose A2A Server API for Agent-to-Agent protocol support
contextBridge.exposeInMainWorld('a2aAPI', {
  start: (options?: { port?: number }) => ipcRenderer.invoke('a2a:start', options),
  stop: () => ipcRenderer.invoke('a2a:stop'),
  getStatus: () => ipcRenderer.invoke('a2a:getStatus'),
  getSettings: () => ipcRenderer.invoke('a2a:getSettings'),
  updateSettings: (settings: { port?: number; autoStart?: boolean }) =>
    ipcRenderer.invoke('a2a:updateSettings', settings),
  onVerbose: (callback: (event: unknown) => void) => {
    const handler = (_: unknown, data: unknown) => callback(data)
    ipcRenderer.on('a2a:verbose', handler)
    return () => ipcRenderer.removeListener('a2a:verbose', handler)
  },
})
