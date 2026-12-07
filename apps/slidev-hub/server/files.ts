import type { DeckUploadedFile } from '@myslides/shared-types'
import { access } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { railwayVolumeRoot, uploadsMaxBytes } from './config.js'
import type { ProjectRecord } from './types.js'

const uploadsDirSegments = ['public', '__myslides', 'uploads'] as const

const mimeTypes = new Map<string, string>([
  ['.apng', 'image/apng'],
  ['.avif', 'image/avif'],
  ['.gif', 'image/gif'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain'],
  ['.wav', 'audio/wav'],
  ['.webm', 'video/webm'],
  ['.webp', 'image/webp'],
])

function uploadsRoot(project: ProjectRecord) {
  return resolve(project.dir, ...uploadsDirSegments)
}

function publicPath(fileName: string) {
  return `/__myslides/uploads/${encodeURIComponent(fileName)}`
}

function withinPath(root: string, target: string) {
  const normalizedRoot = resolve(root)
  const normalizedTarget = resolve(target)
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`)
}

function sanitizeFileName(name: string) {
  const base = basename(name).normalize('NFKD')
  const sanitized = base
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return sanitized || `upload-${Date.now()}`
}

function withUniqueSuffix(name: string) {
  const extension = extname(name)
  const stem = extension ? name.slice(0, -extension.length) : name
  return `${stem}-${Date.now()}-${randomUUID().slice(0, 8)}${extension}`
}

function mimeTypeForName(name: string) {
  return mimeTypes.get(extname(name).toLowerCase()) || 'application/octet-stream'
}

export async function getUploadsAvailability(project: ProjectRecord) {
  if (railwayVolumeRoot && !withinPath(railwayVolumeRoot, project.dir)) {
    return {
      writable: false,
      reason: 'Uploads are only available for decks stored on the Railway persistent volume.',
    }
  }

  try {
    const root = uploadsRoot(project)
    await mkdir(root, { recursive: true })
    await access(project.dir, constants.W_OK)
    const probe = resolve(root, `.probe-${Date.now()}-${randomUUID().slice(0, 6)}`)
    await writeFile(probe, '')
    await unlink(probe)
    return { writable: true }
  }
  catch {
    return {
      writable: false,
      reason: 'This deck directory is not writable, so uploads are disabled.',
    }
  }
}

export async function listProjectFiles(project: ProjectRecord): Promise<DeckUploadedFile[]> {
  const root = uploadsRoot(project)
  if (!existsSync(root))
    return []

  const entries = await readdir(root, { withFileTypes: true })
  const files = await Promise.all(entries
    .filter(entry => entry.isFile())
    .map(async (entry) => {
      const absolutePath = resolve(root, entry.name)
      const info = await stat(absolutePath)
      return {
        name: entry.name,
        publicPath: publicPath(entry.name),
        sizeBytes: info.size,
        mimeType: mimeTypeForName(entry.name),
        modifiedAt: info.mtime.toISOString(),
      } satisfies DeckUploadedFile
    }))

  return files.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
}

export async function saveProjectUpload(project: ProjectRecord, file: File) {
  if (!file.name)
    throw new Error('Upload file is missing a filename')
  if (file.size > uploadsMaxBytes)
    throw new Error(`Upload exceeds ${Math.round(uploadsMaxBytes / (1024 * 1024))} MB limit`)

  const availability = await getUploadsAvailability(project)
  if (!availability.writable)
    throw new Error(availability.reason || 'Uploads are unavailable for this deck')

  const root = uploadsRoot(project)
  await mkdir(root, { recursive: true })

  const safeName = withUniqueSuffix(sanitizeFileName(file.name))
  const targetPath = resolve(root, safeName)
  await writeFile(targetPath, Buffer.from(await file.arrayBuffer()), { flag: 'wx' })

  const info = await stat(targetPath)
  return {
    name: safeName,
    publicPath: publicPath(safeName),
    sizeBytes: info.size,
    mimeType: file.type || mimeTypeForName(safeName),
    modifiedAt: info.mtime.toISOString(),
  } satisfies DeckUploadedFile
}

export async function deleteProjectUpload(project: ProjectRecord, fileName: string) {
  const safeName = basename(fileName)
  if (!safeName || safeName !== fileName)
    throw new Error('Invalid file name')

  const targetPath = resolve(uploadsRoot(project), safeName)
  if (!withinPath(uploadsRoot(project), targetPath))
    throw new Error('Invalid file path')
  if (!existsSync(targetPath))
    throw new Error(`Unknown file: ${safeName}`)

  await unlink(targetPath)
}
