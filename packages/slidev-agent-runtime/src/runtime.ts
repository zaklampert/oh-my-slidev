import type { AgentFileChange, AgentMessage, AgentProject, AgentProjectView, AgentRunEvent, AgentThread } from '@myslides/slidev-agent-shared-types'
import { getModel } from '@mariozechner/pi-ai'
import { AuthStorage, createAgentSession, createCodingTools, DefaultResourceLoader, ModelRegistry, SessionManager, type ToolDefinition } from '@mariozechner/pi-coding-agent'
import type { ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, extname, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentProjectState, AgentRuntimeConfig, AttachedProjectRef, SendMessageInput, SlidevAgentRuntime } from './types.js'

function timestamp() {
  return new Date().toISOString()
}

function withinRoot(rootDir: string, filePath: string) {
  const normalizedRoot = resolve(rootDir)
  const normalizedTarget = resolve(filePath)
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`)
}

const TRACKED_FILE_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.json',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.vue',
  '.css',
  '.yaml',
  '.yml',
])

const DEFAULT_PROVIDER = 'zai'
const DEFAULT_MODEL = 'glm-4.7'

async function collectProjectFiles(rootDir: string, currentDir = rootDir, files = new Map<string, string>()) {
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.slidev-hub' || entry.name === '.pi')
      continue

    const absolutePath = resolve(currentDir, entry.name)
    if (!withinRoot(rootDir, absolutePath))
      continue

    if (entry.isDirectory()) {
      await collectProjectFiles(rootDir, absolutePath, files)
      continue
    }

    if (!TRACKED_FILE_EXTENSIONS.has(extname(entry.name)))
      continue

    const fileStat = await stat(absolutePath)
    files.set(relative(rootDir, absolutePath), `${fileStat.mtimeMs}:${fileStat.size}`)
  }
  return files
}

async function ensureDir(path: string) {
  await mkdir(path, { recursive: true })
}

function stripLeadingFrontmatter(content: string) {
  return content.replace(/^---\n[\s\S]*?\n---\n?/, '')
}

function detectDefaultSlotViolations(content: string) {
  const warnings: string[] = []
  const slides = content.split(/\n---\s*\n/g)

  for (const [index, slide] of slides.entries()) {
    if (!slide.includes('<template v-slot:default'))
      continue

    const body = stripLeadingFrontmatter(slide)
    const firstTemplateIndex = body.search(/<template\s+v-slot:/)
    if (firstTemplateIndex < 0)
      continue

    const prefix = body.slice(0, firstTemplateIndex).trim()
    if (prefix) {
      warnings.push(`Slide ${index + 1} contains content before an explicit <template v-slot:default> block.`)
    }
  }

  return warnings
}

function asErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown error.'
}

function getProviderEnvKey(provider: string) {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

function getToolResultText(result: unknown) {
  if (!result || typeof result !== 'object' || !('content' in result) || !Array.isArray(result.content))
    return ''

  return result.content
    .filter((block): block is { type: string, text?: string } => typeof block === 'object' && block !== null && 'type' in block)
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function detectMimeType(filePath: string) {
  const extension = extname(filePath).toLowerCase()
  if (extension === '.pdf')
    return 'application/pdf'
  if (extension === '.png')
    return 'image/png'
  if (extension === '.jpg' || extension === '.jpeg')
    return 'image/jpeg'
  throw new Error(`Unsupported file type for layout parsing: ${filePath}`)
}

async function encodeFileAsDataUrl(filePath: string) {
  const mimeType = detectMimeType(filePath)
  const data = await readFile(filePath)
  return `data:${mimeType};base64,${data.toString('base64')}`
}

async function callZaiLayoutParsing(input: {
  file: string
  requestId: string
  startPageId?: number
  endPageId?: number
  needLayoutVisualization?: boolean
  returnCropImages?: boolean
}) {
  const apiKey = process.env.ZAI_API_KEY?.trim()
  if (!apiKey)
    throw new Error('ZAI_API_KEY is required for extract_pdf.')

  const response = await fetch('https://api.z.ai/api/paas/v4/layout_parsing', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'glm-ocr',
      file: input.file,
      request_id: input.requestId,
      start_page_id: input.startPageId,
      end_page_id: input.endPageId,
      need_layout_visualization: input.needLayoutVisualization,
      return_crop_images: input.returnCropImages,
    }),
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`Z.AI layout_parsing failed (${response.status}): ${text || response.statusText}`)
  }

  return await response.json() as {
    id: string
    created: number
    model: string
    md_results?: string
    layout_details?: Array<Array<{
      index: number
      label: string
      bbox_2d?: number[]
      content?: string
      height?: number
      width?: number
    }>>
    layout_visualization?: string[]
    data_info?: {
      num_pages?: number
      pages?: Array<{ width: number, height: number }>
    }
    usage?: {
      prompt_tokens?: number
      completion_tokens?: number
      total_tokens?: number
    }
    request_id?: string
  }
}

function createSseEvent(event: AgentRunEvent) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function makeAssistantReply(project: AttachedProjectRef, input: SendMessageInput) {
  const locationHint = input.slideContext?.slideTitle
    ? ` for slide "${input.slideContext.slideTitle}"`
    : input.slideContext?.slideNumber != null
      ? ` for slide ${input.slideContext.slideNumber}`
      : ''

  const intentHint = input.intent ? `Intent: ${input.intent}. ` : ''

  return [
    `${intentHint}Attached to Slidev project "${project.name || basename(project.rootDir)}"${locationHint}.`,
    'The reusable Slidev agent runtime is now hosted inside Slidev Hub.',
    `Project root: ${project.rootDir}`,
    `Entry file: ${project.entryFile}`,
    'Pi-backed execution is active through the embedded Slidev agent runtime.',
  ].join('\n')
}

function buildPrompt(project: AttachedProjectRef, input: SendMessageInput, thread: AgentThread) {
  const priorMessages = thread.messages
    .slice(-8)
    .map(message => `${message.role.toUpperCase()}: ${message.text}`)
    .join('\n\n')

  const slideContext = input.slideContext
    ? [
        input.slideContext.slideNumber != null ? `Current slide number: ${input.slideContext.slideNumber}` : '',
        input.slideContext.slideTitle ? `Current slide title: ${input.slideContext.slideTitle}` : '',
        input.slideContext.slidePath ? `Current slide path: ${input.slideContext.slidePath}` : '',
        input.slideContext.selection ? `Current selection:\n${input.slideContext.selection}` : '',
      ].filter(Boolean).join('\n')
    : 'No active slide context provided.'

  return [
    'You are the Slidev agent hosted inside Slidev Hub.',
    'You are an expert at working with Slidev projects.',
    `Project name: ${project.name || basename(project.rootDir)}`,
    `Project root: ${project.rootDir}`,
    `Entry file: ${project.entryFile}`,
    input.intent ? `User intent: ${input.intent}` : '',
    '',
    'Recent conversation:',
    priorMessages || 'No prior messages.',
    '',
    'Current slide context:',
    slideContext,
    '',
    'User request:',
    input.text,
  ].filter(Boolean).join('\n')
}

function buildRuntimeSystemPrompt(project: AttachedProjectRef) {
  return [
    'You are the Slidev agent hosted inside Slidev Hub.',
    'You are an expert at working with Slidev projects and presentation craft.',
    'Use the available Slidev skills progressively instead of front-loading every reference.',
    'Before making edits, inspect the relevant project files and only pull the specific Slidev skill details you need.',
    'Prefer targeted, minimal edits that preserve working Slidev syntax and structure.',
    'When editing layout slot slides, never place normal slide content before an explicit <template v-slot:default> block.',
    'If a slide uses named slots, keep all default-slot content inside that slot or use Slidev slot sugar markers like ::right:: and ::default::.',
    'You may work across the entire attached Slidev project root, including imported markdown, components, styles, and config files.',
    `Attached project root: ${project.rootDir}`,
    `Primary entry file: ${project.entryFile}`,
  ].join('\n')
}

function createExtractPdfTool(project: AttachedProjectRef): ToolDefinition {
  const parameters = {
    type: 'object',
    properties: {
      filePath: {
        type: 'string',
        description: 'Path to a PDF, PNG, JPG, or JPEG file inside the attached project.',
      },
      startPageId: {
        type: 'integer',
        minimum: 1,
        description: 'Optional start page when parsing a PDF.',
      },
      endPageId: {
        type: 'integer',
        minimum: 1,
        description: 'Optional end page when parsing a PDF.',
      },
      needLayoutVisualization: {
        type: 'boolean',
        description: 'Whether to include layout visualization URLs in the result.',
      },
      returnCropImages: {
        type: 'boolean',
        description: 'Whether to include crop image data in the result when supported.',
      },
    },
    required: ['filePath'],
    additionalProperties: false,
  } as never

  return {
    name: 'extract_pdf',
    label: 'Extract PDF',
    description: 'Parse a PDF or image with Z.AI layout_parsing using glm-ocr and return the extracted markdown plus layout metadata.',
    promptSnippet: 'extract_pdf(filePath, startPageId?, endPageId?) extracts markdown and layout metadata from a PDF or image with glm-ocr.',
    parameters,
    execute: async (_toolCallId, params) => {
      const input = params as {
        filePath: string
        startPageId?: number
        endPageId?: number
        needLayoutVisualization?: boolean
        returnCropImages?: boolean
      }

      const requestedPath = input.filePath.trim()
      const resolvedPath = resolve(project.rootDir, requestedPath)
      if (!withinRoot(project.rootDir, resolvedPath))
        throw new Error(`File path must stay within the attached project root: ${requestedPath}`)
      if (!existsSync(resolvedPath))
        throw new Error(`File not found: ${requestedPath}`)

      const file = await encodeFileAsDataUrl(resolvedPath)
      const response = await callZaiLayoutParsing({
        file,
        requestId: `slidev-hub-${randomUUID()}`,
        startPageId: input.startPageId,
        endPageId: input.endPageId,
        needLayoutVisualization: input.needLayoutVisualization,
        returnCropImages: input.returnCropImages,
      })

      const relativePath = relative(project.rootDir, resolvedPath) || basename(resolvedPath)
      const pageCount = response.data_info?.num_pages
      const extractedMarkdown = response.md_results?.trim() || 'No markdown result returned.'
      const layoutElementCount = response.layout_details?.reduce((count, page) => count + page.length, 0) ?? 0

      return {
        content: [
          {
            type: 'text',
            text: [
              `Layout parsing completed for ${relativePath}.`,
              pageCount != null ? `Pages: ${pageCount}` : '',
              `Layout elements: ${layoutElementCount}`,
              '',
              extractedMarkdown,
            ].filter(Boolean).join('\n'),
          },
        ],
        details: {
          filePath: relativePath,
          pageCount,
          layoutElementCount,
          model: response.model,
          requestId: response.request_id,
          usage: response.usage,
          layoutDetails: response.layout_details,
          layoutVisualization: response.layout_visualization,
          dataInfo: response.data_info,
        },
      }
    },
  }
}

async function createPiSession(projectId: string, project: AttachedProjectRef, dataRoot: string, skillsRoot: string) {
  const provider = process.env.SLIDEV_AGENT_PROVIDER || DEFAULT_PROVIDER
  const modelId = process.env.SLIDEV_AGENT_MODEL || DEFAULT_MODEL
  const model = getModel(provider as never, modelId)
  if (!model)
    throw new Error(`Unable to resolve model ${provider}/${modelId}. Set SLIDEV_AGENT_PROVIDER and SLIDEV_AGENT_MODEL.`)

  const agentDir = resolve(dataRoot, 'pi')
  const sessionsRoot = resolve(dataRoot, 'sessions', projectId)
  await ensureDir(agentDir)
  await ensureDir(sessionsRoot)

  const authStorage = AuthStorage.create(resolve(agentDir, 'auth.json'))
  const envApiKey = process.env[getProviderEnvKey(provider)]
  if (envApiKey)
    authStorage.setRuntimeApiKey(provider, envApiKey)
  const modelRegistry = new ModelRegistry(authStorage)
  const resourceLoader = new DefaultResourceLoader({
    cwd: project.rootDir,
    agentDir,
    additionalSkillPaths: [skillsRoot],
    appendSystemPrompt: buildRuntimeSystemPrompt(project),
  })
  await resourceLoader.reload()

  return createAgentSession({
    cwd: project.rootDir,
    agentDir,
    model,
    authStorage,
    modelRegistry,
    resourceLoader,
    tools: createCodingTools(project.rootDir),
    customTools: [createExtractPdfTool(project)],
    sessionManager: SessionManager.continueRecent(project.rootDir, sessionsRoot),
  })
}

export function createSlidevAgentRuntime(config: AgentRuntimeConfig): SlidevAgentRuntime {
  const listeners = new Map<string, Set<ServerResponse>>()
  const activeRuns = new Map<string, Promise<void>>()
  const stateMutations = new Map<string, Promise<void>>()

  function log(projectId: string, message: string) {
    try {
      void config.onLog?.(projectId, message)
    }
    catch {}
  }

  async function getProjectStatePath(projectId: string) {
    const dir = resolve(config.dataRoot, 'projects')
    await ensureDir(dir)
    return resolve(dir, `${projectId}.json`)
  }

  async function loadState(projectId: string) {
    const path = await getProjectStatePath(projectId)
    if (!existsSync(path))
      return null
    try {
      return JSON.parse(await readFile(path, 'utf8')) as AgentProjectState
    }
    catch (error) {
      const backupPath = `${path}.corrupt-${Date.now()}`
      await rename(path, backupPath).catch(() => {})
      console.error(`[slidev-agent-runtime] state for ${projectId} was corrupt and has been moved to ${backupPath}: ${asErrorMessage(error)}`)
      return null
    }
  }

  async function saveState(state: AgentProjectState) {
    const path = await getProjectStatePath(state.project.id)
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`)
  }

  async function mutateState<T>(projectId: string, mutate: (state: AgentProjectState | null) => Promise<T>) {
    const previous = stateMutations.get(projectId) || Promise.resolve()
    let result!: T
    const next = previous
      .catch(() => {})
      .then(async () => {
        const state = await loadState(projectId)
        result = await mutate(state)
      })
    stateMutations.set(projectId, next.then(() => {}))
    await next
    if (stateMutations.get(projectId) === next)
      stateMutations.delete(projectId)
    return result
  }

  function emit(projectId: string, event: AgentRunEvent) {
    const subscribers = listeners.get(projectId)
    if (!subscribers?.size)
      return

    const payload = createSseEvent(event)
    for (const response of subscribers)
      response.write(payload)
  }

  async function attachProject(project: AttachedProjectRef): Promise<AgentProjectView> {
    if (!withinRoot(project.rootDir, project.entryFile))
      throw new Error(`Entry file ${project.entryFile} must be inside ${project.rootDir}`)

    return mutateState(project.id, async (existing) => {
      if (existing) {
        existing.project.rootDir = project.rootDir
        existing.project.entryFile = project.entryFile
        existing.project.name = project.name
        existing.project.source = project.source
        await saveState(existing)
        return {
          ...existing.project,
          thread: existing.thread,
          changes: existing.changes,
        }
      }

      const now = timestamp()
      const agentProject: AgentProject = {
        id: project.id,
        rootDir: project.rootDir,
        entryFile: project.entryFile,
        attachedAt: now,
        name: project.name,
        source: project.source,
      }

      const thread: AgentThread = {
        id: `thread-${project.id}`,
        projectId: project.id,
        createdAt: now,
        updatedAt: now,
        messages: [],
      }

      const state: AgentProjectState = {
        project: agentProject,
        thread,
        changes: [],
        events: [],
      }

      await saveState(state)
      return {
        ...state.project,
        thread: state.thread,
        changes: state.changes,
      }
    })
  }

  async function getProject(projectId: string) {
    const resolved = await config.resolveProject(projectId)
    return attachProject(resolved)
  }

  async function getThread(projectId: string) {
    const project = await getProject(projectId)
    return project.thread
  }

  async function listChanges(projectId: string) {
    const project = await getProject(projectId)
    return project.changes
  }

  async function getStatus(projectId: string) {
    const state = await loadState(projectId)
    return {
      attached: Boolean(state),
      projectId,
      threadId: state?.thread.id,
    }
  }

  async function appendEvent(projectId: string, event: AgentRunEvent, options?: { persist?: boolean }) {
    if (options?.persist !== false) {
      await mutateState(projectId, async (state) => {
        if (!state)
          return
        state.events.push(event)
        state.events = state.events.slice(-200)
        await saveState(state)
      })
    }
    emit(projectId, event)
  }

  async function sendMessage(projectId: string, input: SendMessageInput) {
    const state = await loadState(projectId) || (() => {
      throw new Error(`Project ${projectId} is not attached`)
    })()

    if (activeRuns.has(projectId))
      throw new Error(`Project ${projectId} already has an active agent run`)

    const runId = `run-${randomUUID()}`
    const createdAt = timestamp()
    const userMessage: AgentMessage = {
      id: `msg-${randomUUID()}`,
      role: 'user',
      text: input.text,
      createdAt,
      intent: input.intent,
      client: input.client,
      slideContext: input.slideContext,
    }

    await mutateState(projectId, async (latest) => {
      if (!latest)
        throw new Error(`Project ${projectId} is not attached`)
      latest.thread.messages.push(userMessage)
      latest.thread.updatedAt = createdAt
      await saveState(latest)
    })

    await appendEvent(projectId, {
      id: `event-${randomUUID()}`,
      projectId,
      threadId: state.thread.id,
      runId,
      type: 'run.started',
      timestamp: createdAt,
      messageId: userMessage.id,
      payload: {
        intent: input.intent,
        client: input.client,
      },
    })

    const execution = (async () => {
      const projectRef = await config.resolveProject(projectId)
      const prompt = buildPrompt(projectRef, input, state.thread)
      const beforeFiles = await collectProjectFiles(projectRef.rootDir)
      const assistantMessageId = `msg-${randomUUID()}`
      let assistantText = ''
      let piEnabled = true

      log(projectId, `agent run started (runId=${runId}, intent=${input.intent || 'unspecified'})`)

      try {
        const { session } = await createPiSession(projectId, projectRef, config.dataRoot, config.skillsRoot)
        const unsubscribe = session.subscribe((event) => {
          try {
            if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta' && typeof event.assistantMessageEvent.delta === 'string') {
              assistantText += event.assistantMessageEvent.delta
              void appendEvent(projectId, {
                id: `event-${randomUUID()}`,
                projectId,
                threadId: state.thread.id,
                runId,
                type: 'message.delta',
                timestamp: timestamp(),
                messageId: assistantMessageId,
                payload: {
                  delta: event.assistantMessageEvent.delta,
                },
              }, { persist: false })
            }

            if (event.type === 'message_end' && typeof event.message === 'object' && event.message && 'role' in event.message && event.message.role === 'assistant') {
              const textBlocks = Array.isArray((event.message as { content?: unknown }).content)
                ? (event.message as { content: Array<{ type?: string, text?: string }> }).content
                    .filter(block => block?.type === 'text' && typeof block.text === 'string')
                    .map(block => block.text)
                : []
              if (textBlocks.length)
                assistantText = textBlocks.join('\n')
            }

            if (event.type === 'tool_execution_start') {
              log(projectId, `tool started: ${event.toolName}${event.args ? ` args=${JSON.stringify(event.args)}` : ''}`)
              void appendEvent(projectId, {
                id: `event-${randomUUID()}`,
                projectId,
                threadId: state.thread.id,
                runId,
                type: 'tool.started',
                timestamp: timestamp(),
                payload: {
                  toolName: event.toolName,
                },
              }, { persist: false })
            }

            if (event.type === 'tool_execution_end') {
              const resultText = getToolResultText(event.result)
              const excerpt = resultText ? resultText.slice(0, 1000) : ''
              log(projectId, `tool completed: ${event.toolName} error=${event.isError}${excerpt ? ` result=${JSON.stringify(excerpt)}` : ''}`)
              void appendEvent(projectId, {
                id: `event-${randomUUID()}`,
                projectId,
                threadId: state.thread.id,
                runId,
                type: 'tool.completed',
                timestamp: timestamp(),
                payload: {
                  toolName: event.toolName,
                  isError: event.isError,
                  excerpt,
                },
              }, { persist: !event.isError })
            }
          }
          catch (error) {
            console.error(`[slidev-agent-runtime] failed to process Pi event for ${projectId}: ${asErrorMessage(error)}`)
            log(projectId, `failed to process Pi event: ${asErrorMessage(error)}`)
          }
        })

        await session.prompt(prompt)
        unsubscribe()
      }
      catch (error) {
        piEnabled = false
        log(projectId, `agent runtime error: ${asErrorMessage(error)}`)
        assistantText = [
          'Pi is not configured for live execution yet.',
          asErrorMessage(error),
          '',
          makeAssistantReply(projectRef, input),
        ].join('\n')
      }

      const afterFiles = await collectProjectFiles(projectRef.rootDir)
      const changedFiles: AgentFileChange[] = []
      const validationWarnings: string[] = []

      for (const [path, fingerprint] of afterFiles.entries()) {
        const previous = beforeFiles.get(path)
        if (!previous) {
          changedFiles.push({
            id: `change-${randomUUID()}`,
            projectId,
            path,
            action: 'created',
            summary: 'Created by agent run.',
            createdAt: timestamp(),
          })
          continue
        }
        if (previous !== fingerprint) {
          changedFiles.push({
            id: `change-${randomUUID()}`,
            projectId,
            path,
            action: 'updated',
            summary: 'Updated by agent run.',
            createdAt: timestamp(),
          })
        }
      }

      for (const path of beforeFiles.keys()) {
        if (!afterFiles.has(path)) {
          changedFiles.push({
            id: `change-${randomUUID()}`,
            projectId,
            path,
            action: 'deleted',
            summary: 'Deleted by agent run.',
            createdAt: timestamp(),
          })
        }
      }

      for (const change of changedFiles) {
        if (change.action === 'deleted' || !change.path.endsWith('.md'))
          continue

        try {
          const fileContent = await readFile(resolve(projectRef.rootDir, change.path), 'utf8')
          validationWarnings.push(...detectDefaultSlotViolations(fileContent).map(warning => `${change.path}: ${warning}`))
        }
        catch (error) {
          validationWarnings.push(`${change.path}: failed to validate markdown structure (${asErrorMessage(error)}).`)
        }
      }

      if (validationWarnings.length) {
        log(projectId, `validation warnings: ${validationWarnings.join(' | ')}`)
        assistantText = [
          assistantText,
          '',
          'Validation warnings:',
          ...validationWarnings,
        ].filter(Boolean).join('\n')
      }

      const assistantMessage: AgentMessage = {
        id: assistantMessageId,
        role: 'assistant',
        text: assistantText || (piEnabled ? 'Agent finished without text output.' : 'Agent runtime unavailable.'),
        createdAt: timestamp(),
      }

      await mutateState(projectId, async (latest) => {
        if (!latest)
          throw new Error(`Project ${projectId} is not attached`)
        latest.thread.messages.push(assistantMessage)
        latest.thread.updatedAt = assistantMessage.createdAt
        latest.changes.push(...changedFiles)
        latest.changes = latest.changes.slice(-50)
        await saveState(latest)
      })

      const latest = await loadState(projectId) || state

      await appendEvent(projectId, {
        id: `event-${randomUUID()}`,
        projectId,
        threadId: latest.thread.id,
        runId,
        type: 'message.completed',
        timestamp: assistantMessage.createdAt,
        messageId: assistantMessage.id,
        payload: {
          text: assistantMessage.text,
        },
      })

      for (const change of changedFiles) {
        await appendEvent(projectId, {
          id: `event-${randomUUID()}`,
          projectId,
          threadId: latest.thread.id,
          runId,
          type: 'file.changed',
          timestamp: change.createdAt,
          payload: {
            path: change.path,
            action: change.action,
            summary: change.summary,
          },
        })
      }

      await appendEvent(projectId, {
        id: `event-${randomUUID()}`,
        projectId,
        threadId: latest.thread.id,
        runId,
        type: piEnabled && !validationWarnings.length ? 'run.completed' : 'run.failed',
        timestamp: timestamp(),
        payload: {
          messageCount: latest.thread.messages.length,
          piEnabled,
          validationWarnings,
        },
      })

      log(projectId, `agent run finished (runId=${runId}, piEnabled=${piEnabled}, warnings=${validationWarnings.length}, changes=${changedFiles.length})`)

      await config.onProjectTouched?.(projectId)
    })()

    activeRuns.set(projectId, execution)
    try {
      await execution
    }
    finally {
      activeRuns.delete(projectId)
    }

    return (await loadState(projectId) || state).thread
  }

  function stream(projectId: string, response: ServerResponse) {
    response.statusCode = 200
    response.setHeader('Content-Type', 'text/event-stream')
    response.setHeader('Cache-Control', 'no-cache')
    response.setHeader('Connection', 'keep-alive')
    response.flushHeaders?.()
    response.write(': connected\n\n')

    const subscribers = listeners.get(projectId) || new Set<ServerResponse>()
    subscribers.add(response)
    listeners.set(projectId, subscribers)

    void loadState(projectId).then((state) => {
      for (const event of state?.events || [])
        response.write(createSseEvent(event))
    })

    const heartbeat = setInterval(() => {
      response.write(': heartbeat\n\n')
    }, 15_000)

    const cleanup = () => {
      clearInterval(heartbeat)
      subscribers.delete(response)
      if (!subscribers.size)
        listeners.delete(projectId)
    }

    response.on('close', cleanup)
    response.on('error', cleanup)
    return cleanup
  }

  return {
    attachProject,
    getProject,
    getThread,
    sendMessage,
    listChanges,
    getStatus,
    stream,
  }
}
