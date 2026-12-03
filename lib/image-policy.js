/**
 * image-policy.js —— 按 DSH 当前 session 的沙箱权限决定图片能读/写到哪。
 *
 * 规则（owner 2026-12-04 定）：
 *   - danger-full-access：任意路径；
 *   - workspace-write：只能读写 session 工作区；
 *   - read-only：只能读工作区，不能写；
 *   - 拿不到 sandboxPolicy / 模式未知：按 workspace-write 保守处理。
 *
 * 这里只做路径判定，不碰 QQ 协议；qq_send / qq_save_image 共用。
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { serviceOf } from './env.js'
import { getConfig } from './config.js'

/** 允许的沙箱模式；未知值一律降级为 workspace-write。 */
const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

function normalizeMode(value) {
  const mode = String(value ?? '').trim()
  return MODES.has(mode) ? mode : 'workspace-write'
}

function realOrNull(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

function contains(root, target) {
  const rel = relative(root, target)
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function samePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/**
 * 解析当前 tool 调用所属 session 的文件权限。
 *
 * @param {object} ctx 插件上下文
 * @param {object} exec 工具执行上下文（需要 exec.agent.session）
 * @returns {{mode:string, workspaceRoot:string, full:boolean, canWrite:boolean, source:string}}
 */
export function sessionImagePolicy(ctx, exec) {
  const session = exec?.agent?.session
  const service = serviceOf(ctx, 'sandboxPolicy')
  let mode = 'workspace-write'
  let workspaceRoot = ''
  let source = 'fallback'
  if (session !== undefined && session !== null
    && service !== undefined && service !== null && typeof service.resolve === 'function') {
    try {
      const resolved = service.resolve({ session })
      mode = normalizeMode(resolved?.mode)
      workspaceRoot = String(resolved?.workspaceRoot ?? '')
      source = 'sandboxPolicy'
    } catch {
      // 解析失败按 workspace-write 处理，不因为异常放开权限。
    }
  }
  if (workspaceRoot === '') {
    const cwd = String(session?.header?.cwd ?? '').trim()
    const fallback = String(getConfig()?.workspaceCwd ?? '').trim() || process.cwd()
    workspaceRoot = cwd !== '' ? cwd : fallback
  }
  if (!isAbsolute(workspaceRoot)) workspaceRoot = resolvePath(workspaceRoot)
  const full = mode === 'danger-full-access'
  return {
    mode,
    workspaceRoot,
    full,
    canWrite: mode !== 'read-only',
    source
  }
}

/**
 * 把一个图片路径按权限解析成真实路径。
 *
 * @param {object} policy sessionImagePolicy 的返回值
 * @param {string} input 路径；相对路径按 workspaceRoot 解析
 * @param {object} [options]
 * @param {boolean} [options.write] 是否是写目标
 * @param {boolean} [options.mustExist] 是否要求文件已存在
 * @returns {string} realpath（写目标不存在时是父目录 realpath + basename）
 */
export function resolveImagePath(policy, input, options = {}) {
  const raw = String(input ?? '').trim()
  if (raw === '') throw new Error('图片路径是空的')
  if (raw.includes('\u0000')) throw new Error('图片路径包含 NUL 字节')
  const root = realOrNull(policy.workspaceRoot)
  if (root === null) throw new Error(`会话工作区不存在：${policy.workspaceRoot}`)
  const candidate = isAbsolute(raw) ? raw : resolvePath(root, raw)
  const write = options.write === true

  if (write && policy.canWrite !== true) {
    throw new Error(`当前会话是 ${policy.mode}，没有写文件的权限`)
  }
  if (policy.full) {
    if (options.mustExist === true && !existsSync(candidate)) throw new Error(`图片不存在：${candidate}`)
    return candidate
  }

  const mustExist = options.mustExist !== false
  if (mustExist) {
    const real = realOrNull(candidate)
    if (real === null) throw new Error(`图片不存在：${candidate}`)
    if (contains(root, real) !== true) throw new Error(`路径不在会话工作区内：${candidate}`)
    return real
  }

  const parent = dirname(candidate)
  const realParent = realOrNull(parent)
  if (realParent === null) throw new Error(`目标目录不存在：${parent}`)
  const target = join(realParent, basename(candidate))
  if (!samePath(realParent, root) && contains(root, realParent) !== true) {
    throw new Error(`路径不在会话工作区内：${candidate}`)
  }
  if (contains(root, target) !== true) throw new Error(`路径不在会话工作区内：${candidate}`)
  if (existsSync(target)) {
    const realTarget = realOrNull(target)
    if (realTarget === null || contains(root, realTarget) !== true) {
      throw new Error(`路径不在会话工作区内：${candidate}`)
    }
    const st = statSync(realTarget)
    if (!st.isFile()) throw new Error(`目标不是文件：${candidate}`)
    return realTarget
  }
  return target
}
