/**
 * AI IPC handlers - run AI in main process, expose to renderer via IPC.
 */

import { ipcMain, app, BrowserWindow } from 'electron'
import { startA2AServer, stopA2AServer, getA2AServerStatus, DEFAULT_PORT } from './a2aServer'
import {
  getAIConfigStorageStatus,
  loadAIConfig,
  saveAIConfig,
  type StoredAIConfig,
} from './aiConfigStorage'
import { mergeAIConfigUpdate } from './aiConfigCodec'
import path from 'node:path'
import fs from 'node:fs'
import { LocalAIService } from '../src/ai/local/LocalAIService'
import { extractTextFromDocument } from '../src/ai/local/documentParser'
import { getCongressCacheData } from './congressHandlers'
import { getSECSubmissionsData, getSECFilingContentData } from './secHandlers'
import { getMCPLangChainTools } from './mcpToolBridge'
import { createChatModel } from '../src/ai/createChatModel'
import { HumanMessage, SystemMessage } from '@langchain/core/messages'
import type { DocumentRef, PortfolioContext, ChatMessage, ChatContext, DocumentInsight } from '../src/ai/types'
import { testSlackBotConnection } from '../src/ai/slackBotChat'
import { testA2AAgentConnection } from '../src/ai/a2aAgentChat'
import { parseAcpAgentConfig } from '../src/ai/acpConfig'
import { listAcpCommands, testAcpAgentConnection } from '../src/ai/local/acpAgentChat'
import {
  generateBrandedCustomReportPdf,
  safeReportFileSlug,
} from '../src/services/brandedCustomReportPdf'
import { buildCsvDocument, safeCsvBaseName } from '../src/services/csvDocumentExport'
import { writeLocalStorageFile } from './localStorageHandlers'
import { uploadS3IfConfigured } from './s3Handlers'
import {
  trackerAppendNetWorthAI,
  trackerGetNetWorthLogSummary,
  trackerGetGoalsSummary,
  trackerCreateGoalAI,
  trackerUpdateGoalAI,
} from './trackerHandlers'
import {
  enterpriseGetBalancesSummary,
  enterpriseGetTransactionsSummary,
  enterpriseGetConnectionHealthSummary,
  enterpriseGetBalanceHistorySummary,
} from './enterpriseHandlers'

const CONFIG_FILENAME = 'finocurve-local-storage.json'
const DOCUMENTS_PREFIX = 'finocurve/documents/'
const REPORTS_PREFIX = 'finocurve/reports/'
const PORTFOLIO_CACHE_FILENAME = 'finocurve-portfolio-cache.json'

interface LocalStorageConfig {
  directoryPath: string
}

// Portfolio cache for A2A and other main-process consumers (synced from renderer)
let portfolioContextCache: PortfolioContext | null = null

function getPortfolioCachePath(): string {
  return path.join(app.getPath('userData'), PORTFOLIO_CACHE_FILENAME)
}

function loadPortfolioCache(): PortfolioContext | null {
  if (portfolioContextCache) return portfolioContextCache
  try {
    const p = getPortfolioCachePath()
    if (!fs.existsSync(p)) return null
    const raw = fs.readFileSync(p, 'utf-8')
    const parsed = JSON.parse(raw) as PortfolioContext
    portfolioContextCache = parsed
    return parsed
  } catch {
    return null
  }
}

function savePortfolioCache(ctx: PortfolioContext | null): void {
  portfolioContextCache = ctx
  try {
    const p = getPortfolioCachePath()
    if (ctx) {
      fs.writeFileSync(p, JSON.stringify(ctx), 'utf-8')
    } else if (fs.existsSync(p)) {
      fs.unlinkSync(p)
    }
  } catch {
    /* ignore */
  }
}

/** Build ChatContext from main-process-available data (for A2A) */
function getAIContextForA2A(): ChatContext {
  const portfolio = loadPortfolioCache()
  return {
    // Portfolio totals are available via tools (get_portfolio_summary), not preloaded into prompts.
    portfolioContext: portfolio ?? undefined,
    riskMetrics: undefined,
  }
}

function getLocalStorageConfig(): LocalStorageConfig | null {
  try {
    const configPath = path.join(app.getPath('userData'), CONFIG_FILENAME)
    if (!fs.existsSync(configPath)) return null
    const raw = fs.readFileSync(configPath, 'utf-8')
    const config = JSON.parse(raw) as LocalStorageConfig
    if (!config.directoryPath || !fs.existsSync(config.directoryPath)) return null
    return config
  } catch {
    return null
  }
}

async function getDocumentContentFromLocal(key: string): Promise<{ buffer: Uint8Array; mimeType?: string } | null> {
  const config = getLocalStorageConfig()
  if (!config) return null
  const fullPath = path.join(config.directoryPath, key)
  if (!fs.existsSync(fullPath)) return null
  const buffer = fs.readFileSync(fullPath)
  const mime = key.toLowerCase().endsWith('.pdf') ? 'application/pdf' : undefined
  return { buffer: new Uint8Array(buffer), mimeType: mime }
}

async function getDocumentContentFromS3(key: string): Promise<{ buffer: Uint8Array; mimeType?: string } | null> {
  try {
    const { getS3FileBuffer } = await import('./s3Handlers')
    const result = await getS3FileBuffer(key)
    if (!result) return null
    return {
      buffer: new Uint8Array(result.buffer),
      mimeType: result.contentType,
    }
  } catch {
    return null
  }
}

async function getDocumentContent(key: string, source: 'cloud' | 'local'): Promise<{ buffer: Uint8Array; mimeType?: string } | null> {
  if (source === 'local') return getDocumentContentFromLocal(key)
  return getDocumentContentFromS3(key)
}

function listDocumentsFromLocal(): DocumentRef[] {
  const config = getLocalStorageConfig()
  if (!config) return []
  const baseDir = path.join(config.directoryPath, DOCUMENTS_PREFIX)
  if (!fs.existsSync(baseDir)) return []
  const items: DocumentRef[] = []
  const entries = fs.readdirSync(baseDir, { withFileTypes: true })
  for (const ent of entries) {
    if (ent.isFile()) {
      const key = DOCUMENTS_PREFIX + ent.name
      items.push({ key, fileName: ent.name, source: 'local' })
    }
  }
  return items
}

function listReportsFromLocal(): DocumentRef[] {
  const config = getLocalStorageConfig()
  if (!config) return []
  const baseDir = path.join(config.directoryPath, REPORTS_PREFIX)
  if (!fs.existsSync(baseDir)) return []
  const items: DocumentRef[] = []
  const entries = fs.readdirSync(baseDir, { withFileTypes: true })
  for (const ent of entries) {
    if (ent.isFile()) {
      const key = REPORTS_PREFIX + ent.name
      items.push({ key, fileName: ent.name, source: 'local' })
    }
  }
  return items
}

function getAgentWorkspacePrefix(agentId: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) return null
  return `finocurve/agents/${agentId}/files/`
}

function listAgentWorkspaceFiles(agentId: string): DocumentRef[] {
  const config = getLocalStorageConfig()
  const prefix = getAgentWorkspacePrefix(agentId)
  if (!config || !prefix) return []
  const baseDir = path.join(config.directoryPath, prefix)
  if (!fs.existsSync(baseDir)) return []
  const items: DocumentRef[] = []

  const walk = (directory: string, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name
      const fullPath = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(fullPath, relativePath)
      else if (entry.isFile()) {
        items.push({ key: prefix + relativePath, fileName: relativePath, source: 'local' })
      }
    }
  }
  walk(baseDir)
  return items
}

async function getAgentWorkspaceFileContent(
  agentId: string,
  key: string,
): Promise<{ buffer: Uint8Array; mimeType?: string } | null> {
  const prefix = getAgentWorkspacePrefix(agentId)
  if (!prefix || !key.startsWith(prefix)) return null
  // Only exact keys discovered inside this expert's directory are readable.
  const allowed = listAgentWorkspaceFiles(agentId).some((file) => file.key === key)
  if (!allowed) return null
  return getDocumentContentFromLocal(key)
}

function getFinocurveLogoDataUrlForMain(): string | null {
  const candidates = [
    path.join(app.getAppPath(), 'dist', 'images', 'finocurve-logo-transparent.png'),
    path.join(__dirname, '..', 'dist', 'images', 'finocurve-logo-transparent.png'),
    path.join(process.cwd(), 'public', 'images', 'finocurve-logo-transparent.png'),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const buf = fs.readFileSync(p)
        return `data:image/png;base64,${buf.toString('base64')}`
      } catch {
        /* try next */
      }
    }
  }
  return null
}

async function saveCustomBrandedReportForChat(payload: {
  title: string
  subtitle?: string
  sections: {
    heading: string
    body: string
    tables?: { title?: string; headers: string[]; rows: string[][] }[]
    charts?: (
      | { type: 'bar'; title?: string; labels: string[]; values: number[] }
      | { type: 'line'; title?: string; labels: string[]; values: number[] }
      | { type: 'pie'; title?: string; labels: string[]; values: number[] }
    )[]
  }[]
}): Promise<string> {
  const logo = getFinocurveLogoDataUrlForMain()
  const pdf = generateBrandedCustomReportPdf({
    title: payload.title,
    subtitle: payload.subtitle,
    sections: payload.sections,
    logoDataUrl: logo,
  })
  const dateStr = new Date().toISOString().slice(0, 10)
  const slug = safeReportFileSlug(payload.title)
  const fileName = `FinoCurve_AI_Report_${dateStr}_${slug}.pdf`
  const key = `${DOCUMENTS_PREFIX}${fileName}`

  const notes: string[] = []
  let savedAny = false
  try {
    writeLocalStorageFile(key, pdf)
    savedAny = true
    notes.push(`Saved locally: ${key}`)
  } catch (e) {
    notes.push(`Local: ${e instanceof Error ? e.message : 'failed'}`)
  }
  try {
    const uploaded = await uploadS3IfConfigured(key, pdf, 'application/pdf')
    if (uploaded) {
      savedAny = true
      notes.push(`Uploaded to cloud (S3): ${key}`)
    }
  } catch (e) {
    notes.push(`Cloud: ${e instanceof Error ? e.message : 'failed'}`)
  }

  if (!savedAny) {
    return `Could not save the PDF. ${notes.join(' ')} Ask the user to configure local storage and/or S3 under Settings > Cloud Storage.`
  }
  return [
    'Custom report PDF created with FinoCurve letterhead and branding.',
    ...notes,
    'The file is listed under finocurve/documents/ in the app.',
  ].join('\n')
}

async function saveCustomCsvForChat(payload: {
  fileBaseName: string
  headers: string[]
  rows: string[][]
}): Promise<string> {
  let csvCore: string
  try {
    csvCore = buildCsvDocument({ headers: payload.headers, rows: payload.rows })
  } catch (e) {
    return `Could not build CSV: ${e instanceof Error ? e.message : 'invalid data'}`
  }
  const csvText = `\uFEFF${csvCore}`
  const bytes = new TextEncoder().encode(csvText)
  const dateStr = new Date().toISOString().slice(0, 10)
  const slug = safeCsvBaseName(payload.fileBaseName)
  const fileName = `FinoCurve_AI_Data_${dateStr}_${slug}.csv`
  const key = `${DOCUMENTS_PREFIX}${fileName}`

  const notes: string[] = []
  let savedAny = false
  try {
    writeLocalStorageFile(key, bytes)
    savedAny = true
    notes.push(`Saved locally: ${key}`)
  } catch (e) {
    notes.push(`Local: ${e instanceof Error ? e.message : 'failed'}`)
  }
  try {
    const uploaded = await uploadS3IfConfigured(key, bytes, 'text/csv; charset=utf-8')
    if (uploaded) {
      savedAny = true
      notes.push(`Uploaded to cloud (S3): ${key}`)
    }
  } catch (e) {
    notes.push(`Cloud: ${e instanceof Error ? e.message : 'failed'}`)
  }

  if (!savedAny) {
    return `Could not save the CSV. ${notes.join(' ')} Ask the user to configure local storage and/or S3 under Settings > Cloud Storage.`
  }
  return [
    'CSV file created (UTF-8 with BOM for Excel).',
    ...notes,
    'The file is listed under finocurve/documents/ in the app; the user can open it in Excel or Google Sheets.',
  ].join('\n')
}

function storedConfigToAIConfig(stored: StoredAIConfig) {
  return {
    provider: 'local' as const,
    providerType: stored.provider,
    model: stored.model,
    ollamaBaseUrl: stored.ollamaBaseUrl ?? 'http://localhost:11434',
    bedrockRegion: stored.bedrockRegion,
    bedrockAccessKeyId: stored.bedrockAccessKeyId,
    bedrockSecretKey: stored.bedrockSecretKey,
    azureEndpoint: stored.azureEndpoint,
    azureApiKey: stored.azureApiKey,
    azureDeployment: stored.azureDeployment,
  }
}

export function registerAIHandlers(): void {
  let aiService: LocalAIService | null = null
  let routerService: LocalAIService | null = null
  const agentServices = new Map<string, LocalAIService>()

  function createService(stored: StoredAIConfig): LocalAIService {
    return new LocalAIService({
      getDocumentContent,
      getPortfolioContext: async () => loadPortfolioCache(),
      getDocumentList: async () => listDocumentsFromLocal(),
      getReportList: async () => listReportsFromLocal(),
      getAgentWorkspaceFiles: async (agentId: string) => listAgentWorkspaceFiles(agentId),
      getAgentWorkspaceFileContent,
      getRiskMetrics: async () => 'Not available',
      getCongressCache: async () => getCongressCacheData(),
      getSECSubmissions: (tickerOrCik: string) => getSECSubmissionsData(tickerOrCik),
      getSECFilingContent: (tickerOrCik: string, accessionNumber: string) =>
        getSECFilingContentData(tickerOrCik, accessionNumber),
      getMCPTools: () => getMCPLangChainTools(),
      saveCustomBrandedReport: saveCustomBrandedReportForChat,
      saveCustomCsvDocument: saveCustomCsvForChat,
      appendNetWorthEntry: trackerAppendNetWorthAI,
      getNetWorthLogSummary: trackerGetNetWorthLogSummary,
      getTrackerGoalsSummary: async () => trackerGetGoalsSummary(loadPortfolioCache()),
      createTrackerGoal: async (args) =>
        trackerCreateGoalAI({
          ...args,
          portfolio: loadPortfolioCache(),
        }),
      updateTrackerGoal: async (args) =>
        trackerUpdateGoalAI({
          ...args,
          portfolio: loadPortfolioCache(),
        }),
      getEnterpriseBalances: enterpriseGetBalancesSummary,
      getEnterpriseTransactions: enterpriseGetTransactionsSummary,
      getEnterpriseConnectionHealth: enterpriseGetConnectionHealthSummary,
      getEnterpriseBalanceHistory: enterpriseGetBalanceHistorySummary,
      config: storedConfigToAIConfig(stored),
    })
  }

  async function getService(): Promise<LocalAIService> {
    if (!aiService) {
      aiService = createService(await loadAIConfig())
    }
    return aiService
  }

  async function getRouterService(): Promise<LocalAIService> {
    const stored = await loadAIConfig()
    if (!stored.routerProvider || stored.routerProvider === 'default') return getService()

    if (!routerService) {
      routerService = createService({
        ...stored,
        provider: 'ollama',
        model: stored.routerModel?.trim() || 'llama3.2',
        ollamaBaseUrl:
          stored.routerOllamaBaseUrl?.trim() ||
          stored.ollamaBaseUrl ||
          'http://localhost:11434',
      })
    }
    return routerService
  }

  async function getAgentService(persona: NonNullable<ChatContext['agentPersona']>): Promise<LocalAIService> {
    if (!persona.provider || persona.provider === 'slack' || persona.provider === 'a2a' || persona.provider === 'acp') return getService()

    const stored = await loadAIConfig()
    const providerDefaults: Record<NonNullable<typeof persona.provider>, string> = {
      ollama: 'llama3.2',
      bedrock: 'anthropic.claude-3-haiku-20240307-v1:0',
      azure: 'gpt-4',
    }
    const model = persona.model?.trim() ||
      (stored.provider === persona.provider ? stored.model : providerDefaults[persona.provider])
    const inheritedSecret = (value: string | undefined) =>
      value && value !== '••••••••' ? value : undefined
    const overrides = {
      ollamaBaseUrl: persona.ollamaBaseUrl?.trim() || stored.ollamaBaseUrl,
      bedrockRegion: persona.bedrockRegion?.trim() || stored.bedrockRegion,
      bedrockAccessKeyId: persona.bedrockAccessKeyId?.trim() || stored.bedrockAccessKeyId,
      bedrockSecretKey: inheritedSecret(persona.bedrockSecretKey) || stored.bedrockSecretKey,
      azureEndpoint: persona.azureEndpoint?.trim() || stored.azureEndpoint,
      azureApiKey: inheritedSecret(persona.azureApiKey) || stored.azureApiKey,
    }
    const cacheKey = JSON.stringify([persona.provider, model, overrides])
    const cached = agentServices.get(cacheKey)
    if (cached) return cached

    const agentConfig: StoredAIConfig = {
      ...stored,
      provider: persona.provider,
      model,
      ...overrides,
      ...(persona.provider === 'azure' ? { azureDeployment: model } : {}),
    }
    const service = createService(agentConfig)
    agentServices.set(cacheKey, service)
    return service
  }

  function resetService() {
    aiService = null
    routerService = null
    agentServices.clear()
  }

  // =============================================
  // AI Config IPC Handlers
  // =============================================

  ipcMain.handle('ai-config-get', async () => {
    const config = await loadAIConfig()
    const storageStatus = await getAIConfigStorageStatus()
    return {
      ...config,
      bedrockSecretKey: config.bedrockSecretKey ? '••••••••' : '',
      azureApiKey: config.azureApiKey ? '••••••••' : '',
      secretStorageEncryptionAvailable: storageStatus.encryptionAvailable,
      secretStorageWarning: storageStatus.warning,
    }
  })

  ipcMain.handle('ai-config-save', async (_event, payload: StoredAIConfig) => {
    const existing = await loadAIConfig()
    const toSave = mergeAIConfigUpdate(existing, payload)
    const storageResult = await saveAIConfig(toSave)
    resetService()
    return { ok: true, ...storageResult }
  })

  async function testConnection(config: {
    provider: StoredAIConfig['provider'] | 'slack' | 'a2a' | 'acp'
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
  }): Promise<{
    ok: boolean
    error?: string
    modelCount?: number
    dmChannel?: string
    agentName?: string
    agents?: { id: string; name: string; description?: string }[]
  }> {
    const { provider } = config
    try {
      if (provider === 'ollama') {
        const baseUrl = (config.ollamaBaseUrl || 'http://localhost:11434').replace(/\/$/, '')
        const res = await fetch(`${baseUrl}/api/tags`)
        if (!res.ok) throw new Error(`Connection failed: ${res.status}`)
        const data = (await res.json()) as { models?: { name: string }[] }
        const modelNames = (data.models ?? []).map((m) => m.name)
        const modelToCheck = config.model
        if (modelToCheck && !modelNames.includes(modelToCheck)) {
          return { ok: false, error: `Model '${modelToCheck}' not found. Run: ollama pull ${modelToCheck}` }
        }
        return { ok: true, modelCount: modelNames.length }
      }
      if (provider === 'bedrock') {
        const aiConfig = storedConfigToAIConfig({
          ...(await loadAIConfig()),
          provider: 'bedrock',
          model: config.model || 'anthropic.claude-3-haiku-20240307-v1:0',
          bedrockRegion: config.bedrockRegion,
          bedrockAccessKeyId: config.bedrockAccessKeyId,
          bedrockSecretKey: config.bedrockSecretKey,
        })
        const model = createChatModel(aiConfig)
        await model.invoke([new HumanMessage('Say OK')])
        return { ok: true }
      }
      if (provider === 'azure') {
        const aiConfig = storedConfigToAIConfig({
          ...(await loadAIConfig()),
          provider: 'azure',
          model: config.model || 'gpt-4',
          azureEndpoint: config.azureEndpoint,
          azureApiKey: config.azureApiKey,
          azureDeployment: config.azureDeployment,
        })
        const model = createChatModel(aiConfig)
        await model.invoke([new HumanMessage('Say OK')])
        return { ok: true }
      }
      if (provider === 'slack') {
        return testSlackBotConnection({
          userToken: config.slackUserToken || '',
          botUserId: config.slackBotUserId || '',
          dmChannel: config.slackDmChannel,
        })
      }
      if (provider === 'acp') {
        const acp = parseAcpAgentConfig({ acpCommand: config.acpCommand, acpCwd: config.acpCwd, acpMode: config.acpMode })
        if (!acp) return { ok: false, error: 'Enter the command that starts the ACP agent.' }
        return testAcpAgentConnection(acp)
      }
      if (provider === 'a2a') {
        return testA2AAgentConnection({
          url: config.a2aUrl || '',
          token: config.a2aToken?.trim() || undefined,
          agentId: config.a2aAgentId?.trim() || undefined,
        })
      }
      return { ok: false, error: `Unknown provider: ${provider}` }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Connection failed' }
    }
  }

  ipcMain.handle('ai-check-ollama', async () => {
    const stored = await loadAIConfig()
    if (stored.provider !== 'ollama') {
      return testConnection({ ...stored, provider: stored.provider })
    }
    return testConnection({
      provider: 'ollama',
      model: stored.model,
      ollamaBaseUrl: stored.ollamaBaseUrl,
    })
  })

  ipcMain.handle('ai-check-connection', async () => {
    const stored = await loadAIConfig()
    return testConnection({
      provider: stored.provider,
      model: stored.model,
      ollamaBaseUrl: stored.ollamaBaseUrl,
      bedrockRegion: stored.bedrockRegion,
      bedrockAccessKeyId: stored.bedrockAccessKeyId,
      bedrockSecretKey: stored.bedrockSecretKey,
      azureEndpoint: stored.azureEndpoint,
      azureApiKey: stored.azureApiKey,
      azureDeployment: stored.azureDeployment,
    })
  })

  ipcMain.handle('ai-acp-commands', async (
    _event,
    payload: { acpCommand?: string; acpCwd?: string; acpMode?: string; sessionId?: string },
  ) => {
    const config = parseAcpAgentConfig(payload)
    if (!config) return { ok: false, commands: [], error: 'The expert has no ACP command.' }
    try {
      const sessionId = typeof payload.sessionId === 'string' && payload.sessionId ? payload.sessionId : undefined
      return { ok: true, commands: await listAcpCommands(config, sessionId) }
    } catch (error) {
      return { ok: false, commands: [], error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('ai-test-connection', async (
    _event,
    payload: {
      provider: StoredAIConfig['provider'] | 'slack' | 'a2a' | 'acp'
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
    }
  ) => {
    const existing = await loadAIConfig()
    const merged = {
      ...payload,
      bedrockSecretKey: payload.bedrockSecretKey && payload.bedrockSecretKey !== '••••••••'
        ? payload.bedrockSecretKey
        : existing.bedrockSecretKey,
      azureApiKey: payload.azureApiKey && payload.azureApiKey !== '••••••••'
        ? payload.azureApiKey
        : existing.azureApiKey,
    }
    return testConnection(merged)
  })

  ipcMain.handle('ai-ollama-list-models', async (_event, baseUrl?: string) => {
    try {
      const url = (baseUrl || (await loadAIConfig()).ollamaBaseUrl || 'http://localhost:11434').replace(/\/$/, '')
      const res = await fetch(`${url}/api/tags`)
      if (!res.ok) throw new Error(`Ollama returned ${res.status}`)
      const data = (await res.json()) as { models?: { name: string }[] }
      const names = (data.models ?? []).map((m) => m.name).filter(Boolean).sort()
      return { models: names }
    } catch (err) {
      return { models: [], error: err instanceof Error ? err.message : 'Failed to fetch models' }
    }
  })

  ipcMain.handle('ai-generate-insights', async (
    _event,
    payload: {
      documents: DocumentRef[]
      portfolioContext?: PortfolioContext
    }
  ) => {
    const service = await getService()
    const insights = await service.generateDocumentInsights(
      payload.documents,
      payload.portfolioContext
    )
    return { insights }
  })

  /**
   * One controller per in-flight stream, keyed by window and renderer-chosen
   * stream id. Distinct ids run concurrently (parallel group replies, the chat
   * bubble alongside the Chats screen); reusing an id supersedes that stream.
   * Callers that send no id share a single per-window slot (legacy behaviour).
   */
  const chatAbortControllers = new Map<string, AbortController>()
  const chatStreamKey = (senderId: number, streamId?: string) => `${senderId}:${streamId || 'default'}`

  ipcMain.handle('ai-chat-stream', async (
    event,
    payload: {
      messages: ChatMessage[]
      context: ChatContext
      streamId?: string
    }
  ) => {
    const sender = event.sender
    const streamId = typeof payload.streamId === 'string' && payload.streamId ? payload.streamId : undefined
    const key = chatStreamKey(sender.id, streamId)

    // Register before any await so a cancel sent right after this request is
    // never missed (IPC messages arrive in order).
    chatAbortControllers.get(key)?.abort()
    const controller = new AbortController()
    chatAbortControllers.set(key, controller)
    const send = (chunk: Record<string, unknown>) => {
      if (!sender.isDestroyed()) sender.send('ai-chat-chunk', streamId ? { ...chunk, streamId } : chunk)
    }

    let reasoning = ''
    let answer = ''
    let aborted = false
    let followUps: { label: string; prompt: string }[] | undefined
    let sourceUrl: string | undefined
    let a2aContextId: string | undefined

    try {
      const service = payload.context.backgroundTask === 'group-routing'
        ? await getRouterService()
        : payload.context.agentPersona?.provider
          ? await getAgentService(payload.context.agentPersona)
          : await getService()

      for await (const chunk of service.chat(payload.messages, payload.context, { signal: controller.signal })) {
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        if (chunk.type === 'reasoning') {
          reasoning += chunk.content
          send({ type: 'reasoning', content: chunk.content })
        } else if (chunk.type === 'follow_ups') {
          followUps = chunk.items
          send({ type: 'follow_ups', items: chunk.items })
        } else if (chunk.type === 'source') {
          sourceUrl = chunk.url
          send({ type: 'source', url: chunk.url, label: chunk.label })
        } else if (chunk.type === 'session') {
          a2aContextId = chunk.contextId
        } else if (chunk.type === 'answer') {
          answer += chunk.content
          send({ type: 'answer', content: chunk.content })
        } else {
          send({ ...chunk })
        }
      }
    } catch (err) {
      if (controller.signal.aborted) {
        aborted = true
      } else {
        throw err
      }
    } finally {
      if (chatAbortControllers.get(key) === controller) {
        chatAbortControllers.delete(key)
      }
    }

    if (controller.signal.aborted) aborted = true

    return {
      text: answer,
      reasoning: reasoning || undefined,
      ...(followUps && followUps.length > 0 ? { followUps } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(a2aContextId ? { a2aContextId } : {}),
      ...(aborted ? { aborted: true } : {}),
    }
  })

  /** Cancels one stream by id, or every stream of the calling window when no id is given. */
  ipcMain.handle('ai-chat-cancel', (event, payload?: { streamId?: string }) => {
    const senderId = event.sender.id
    const keys = payload?.streamId
      ? [chatStreamKey(senderId, payload.streamId)]
      : [...chatAbortControllers.keys()].filter((key) => key.startsWith(`${senderId}:`))
    let cancelled = false
    for (const key of keys) {
      const controller = chatAbortControllers.get(key)
      if (!controller) continue
      controller.abort()
      chatAbortControllers.delete(key)
      cancelled = true
    }
    return { ok: cancelled }
  })

  ipcMain.handle('ai-generate-advanced-analysis', async (
    _event,
    payload: {
      riskSummary: string
      portfolioSummary: string
      document?: { key: string; fileName: string; source: 'cloud' | 'local' }
    }
  ) => {
    const service = await getService()
    let documentContent: { fileName: string; text: string } | undefined
    if (payload.document) {
      const content = await getDocumentContent(payload.document.key, payload.document.source)
      if (content) {
        const text = await extractTextFromDocument(content.buffer, content.mimeType, payload.document.fileName)
        if (text && text.trim().length > 10) {
          documentContent = { fileName: payload.document.fileName, text }
        }
      }
    }
    return service.generateAdvancedAnalysis({
      riskSummary: payload.riskSummary,
      portfolioSummary: payload.portfolioSummary,
      documentContent,
    })
  })

  // =============================================
  // A2A Server IPC Handlers
  // =============================================

  const getA2AVerboseCallback = () => (event: { type: string; timestamp: string; data: Record<string, unknown> }) => {
    BrowserWindow.getAllWindows()[0]?.webContents?.send('a2a:verbose', event)
  }

  // Portfolio sync from renderer (for A2A and main-process tool context)
  ipcMain.handle('portfolio-sync', async (_event, payload: PortfolioContext | null) => {
    savePortfolioCache(payload)
    return { ok: true }
  })

  // Start A2A server
  ipcMain.handle('a2a:start', async (_event, options?: { port?: number }) => {
    try {
      const config = await loadAIConfig()
      const port = options?.port ?? config.a2aPort ?? DEFAULT_PORT
      const result = await startA2AServer(getService, {
        port,
        onVerbose: getA2AVerboseCallback(),
        getAIContext: getAIContextForA2A,
      })
      return result
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Failed to start A2A server' }
    }
  })

  // Stop A2A server
  ipcMain.handle('a2a:stop', async () => {
    try {
      const result = await stopA2AServer()
      return result
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Failed to stop A2A server' }
    }
  })

  // Get A2A server status
  ipcMain.handle('a2a:getStatus', async () => {
    try {
      const status = getA2AServerStatus()
      return { success: true, data: status }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Failed to get A2A status' }
    }
  })

  // Get A2A settings (port, autoStart)
  ipcMain.handle('a2a:getSettings', async () => {
    try {
      const config = await loadAIConfig()
      return {
        success: true,
        data: {
          port: config.a2aPort ?? DEFAULT_PORT,
          autoStart: config.a2aAutoStart ?? false,
        },
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Failed to get A2A settings' }
    }
  })

  // Update A2A settings
  ipcMain.handle('a2a:updateSettings', async (_event, settings: { port?: number; autoStart?: boolean }) => {
    try {
      const config = await loadAIConfig()
      if (settings.port !== undefined) {
        config.a2aPort = settings.port
      }
      if (settings.autoStart !== undefined) {
        config.a2aAutoStart = settings.autoStart
      }
      await saveAIConfig(config)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Failed to update A2A settings' }
    }
  })

  // =============================================
  // Auto-start A2A server if configured
  // =============================================
  void (async () => {
    const storedConfig = await loadAIConfig()
    if (storedConfig.a2aAutoStart || storedConfig.a2aEnabled) {
      const port = storedConfig.a2aPort ?? DEFAULT_PORT
      await startA2AServer(getService, {
        port,
        onVerbose: getA2AVerboseCallback(),
        getAIContext: getAIContextForA2A,
      })
    }
  })()
}
