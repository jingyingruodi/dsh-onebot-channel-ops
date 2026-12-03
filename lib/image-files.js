/**
 * image-files.js —— 图片的本地来源解析、读取、另存。
 *
 * 只处理本机文件；权限由 image-policy.js 按当前 session 的沙箱模式判定。
 * 支持三种来源：
 *   - path：显式本地路径；
 *   - index：`收到的图片` 目录序号（1 = 最早）；
 *   - recent：最近收到的第 N 张（1 = 最近）。
 */
import { copyFileSync, existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { listImageDir, readLocalImage } from './collect.js'
import { recentImage } from './images.js'
import { resolveImagePath } from './image-policy.js'

/** 单张图片上限；防止把超大文件塞进 OneBot 或内存。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

function pickReceived(spec) {
  const index = Number(spec?.index ?? 0)
  const recent = Number(spec?.recent ?? 0)
  if (index > 0) {
    const listed = listImageDir(500)
    const item = listed.files[index - 1]
    if (item === undefined) {
      throw new Error(`「收到的图片」目录里没有第 ${index} 张（现有 ${listed.total} 张）`)
    }
    return { path: item.path, name: item.name, label: item.label }
  }
  if (recent > 0) {
    const item = recentImage(recent)
    if (item === null) throw new Error(`没有第 ${recent} 张最近收到的图片`)
    if (String(item.path ?? '') === '') throw new Error(`最近第 ${recent} 张图片没有本地副本，暂时不能发送/另存`)
    return { path: item.path, name: item.name, label: item.name }
  }
  return null
}

/**
 * 解析一个图片来源（不做权限检查）。
 *
 * @param {object} spec {path?, index?, recent?}
 * @returns {{path:string,name:string,label:string}}
 */
export function resolveImageSource(spec) {
  if (spec === null || typeof spec !== 'object') throw new Error('图片来源必须是 {path} / {index} / {recent}')
  const path = String(spec?.path ?? '').trim()
  if (path !== '') return { path, name: basename(path), label: basename(path) }
  const received = pickReceived(spec)
  if (received !== null) return received
  throw new Error('要给 path（本地路径）、index（收到的图片序号）或 recent（最近第几张）')
}

/**
 * 读取一张待发送的图片，并按权限检查源路径。
 *
 * @param {object} spec 图片来源
 * @param {object} policy sessionImagePolicy
 * @returns {{path:string,name:string,data:Uint8Array,mediaType:string,bytes:number}}
 */
export function loadImageForSend(spec, policy) {
  const source = resolveImageSource(spec)
  const real = resolveImagePath(policy, source.path, { mustExist: true })
  const st = statSync(real)
  if (!st.isFile()) throw new Error(`不是文件：${real}`)
  // 先看文件大小再读，避免把超大文件整个读进内存后才拒绝。
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片超过上限（${st.size} > ${MAX_IMAGE_BYTES} 字节）：${real}`)
  }
  const read = readLocalImage(real)
  return {
    path: real,
    name: source.name,
    data: read.data,
    mediaType: read.mediaType,
    bytes: read.bytes
  }
}

/**
 * 把一张图片另存到目标路径。
 *
 * @param {object} spec 图片来源
 * @param {string} destination 目标文件路径
 * @param {object} policy sessionImagePolicy
 * @param {boolean} [overwrite] 是否覆盖已有文件
 * @returns {{path:string,bytes:number,mediaType:string}}
 */
export function saveImageCopy(spec, destination, policy, overwrite = false) {
  const source = resolveImageSource(spec)
  const sourceReal = resolveImagePath(policy, source.path, { mustExist: true })
  const st = statSync(sourceReal)
  if (!st.isFile()) throw new Error(`不是文件：${sourceReal}`)
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片超过上限（${st.size} > ${MAX_IMAGE_BYTES} 字节）：${sourceReal}`)
  }
  const read = readLocalImage(sourceReal)
  let target = resolveImagePath(policy, destination, { write: true, mustExist: false })
  if (existsSync(target)) {
    if (overwrite !== true) throw new Error(`目标已存在（要覆盖请传 overwrite=true）：${target}`)
    const st = statSync(target)
    if (!st.isFile()) throw new Error(`目标不是文件：${target}`)
  }
  try {
    copyFileSync(sourceReal, target)
  } catch (error) {
    throw new Error(`保存图片失败：${error instanceof Error ? error.message : error}`)
  }
  return { path: target, bytes: read.bytes, mediaType: read.mediaType }
}
