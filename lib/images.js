/**
 * images.js —— QQ 图片 -> DSH 附件库 -> image 块。
 *
 * 会话格式是 { type:'image', attachment: ImageAttachmentRef }（dsh 的 wire schema 里 image 是一等块类型），
 * 图片本体走 attachments.saveImages() 存内容寻址附件库，块里只放引用。
 * 模型侧 supportsImages: true，这样投进去 AI 是真能看见图的，不是只看到 [图片] 四个字。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfig } from './config.js'
import { note, serviceOf } from './env.js'
import { DATA_DIR } from './env.js'
import { callOneBot } from './onebot.js'

/** 按内容嗅探媒体类型 —— 别信 URL 后缀，QQ 的下载链接不带扩展名。 */
export function sniffImageMediaType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

/** 媒体类型 → 文件扩展名。 */
export function extOfMediaType(mediaType) {
  return { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[mediaType] ?? 'jpg'
}

/**
 * 改写文件名里的扩展名。
 * QQ 给的文件名永远是 <MD5>.jpg，但内容可能是 GIF / PNG —— 以真实格式为准。
 */
export function withExt(name, ext) {
  const s = String(name ?? '').trim()
  if (s === '') return `image.${ext}`
  const m = /\.[a-z0-9]+$/i.exec(s)
  if (m === null) return `${s}.${ext}`
  return `${s.slice(0, m.index)}.${ext}`
}

/** 这条消息里能下载的图片段。 */
export function imageSegmentsOf(message) {
  if (!Array.isArray(message)) return []
  const list = []
  for (const segment of message) {
    if (segment?.type !== 'image') continue
    const url = String(segment?.data?.url ?? '')
    if (url === '') continue
    list.push({ url, file: String(segment?.data?.file ?? '') })
  }
  return list
}

/** 图片副本目录：默认 <workspaceCwd>\收到的图片；配置 imageCopyDir 可改，设 "off" 关掉。 */
function imageCopyDirOf() {
  const config = getConfig()
  const configured = String(config.imageCopyDir ?? '').trim()
  if (configured.toLowerCase() === 'off') return ''
  if (configured !== '') return configured
  return join(String(config.workspaceCwd ?? '') || DATA_DIR, '收到的图片')
}

/**
 * 落一份人能看的副本（带时间戳命名），返回保存路径。
 * 跟附件库互不影响：哪边失败都不耽误另一边，更不耽误主链路。
 */
function saveImageCopy(data, mediaType, seg, uin) {
  const dir = imageCopyDirOf()
  if (dir === '') return ''
  try {
    mkdirSync(dir, { recursive: true })
    const ext = extOfMediaType(mediaType)
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    // 原名是 QQ 的哈希名，前面加时间戳和来源 QQ 号，既不重名也能一眼看出是谁发的
    const original = String(seg?.file ?? '').replace(/[\\/:*?"<>|]/g, '_').trim()
    const base = original !== ''
      ? original
      : `${createHash('sha256').update(data).digest('hex').slice(0, 8)}.${ext}`
    // ⚠️ 扩展名**按真实格式**改写，不沿用 QQ 给的那个。
    //   QQ 发来的表情包文件名一律是 <MD5>.jpg，但内容经常是 GIF（QQ 商城表情基本都是 GIF）。
    //   之前原样保留 .jpg，导致「看到的格式」和「实际格式」对不上 ——
    //   收藏夹里存进去的 GIF 顶着 .jpg 的名字，AI 看图时也认不出是动图。
    const path = join(dir, `${stamp}_${uin}_${withExt(base, ext)}`)
    writeFileSync(path, data)
    note('image', `副本已存 ${path}`)
    // 记进「最近收到的图片」索引 —— 收藏表情包时要用它拿本地路径。
    // name 用**落盘后的真实文件名**（扩展名已按真实格式修正），别用 QQ 原始的 .jpg 名。
    rememberImage({ path, url: String(seg?.url ?? ''), uin, name: withExt(base, ext), at: Date.now() })
    return path
  } catch (error) {
    note('image', `副本保存失败 ${error instanceof Error ? error.message : error}`)
    return ''
  }
}

/**
 * 最近收到的图片索引（内存环形缓冲，最多 60 张）。
 *
 * 干什么用：用户在教 DSH 认表情包 —— 她收到图片后要能把它**存进 QQ 收藏夹**。
 * 协议端的 add_custom_face 要的是一个「它能读到的图片源」：
 *   - http(s):// —— QQ 的图片直链，**带 rkey 有时效**，过一会儿就失效
 *   - file://    —— 本地文件（协议端跟插件同机，能直接读）
 *   - base64://  —— 内联字节
 * 所以最稳的是用本地副本路径。这个索引就是给「引用最近第 N 张图」用的。
 */
const RECENT_LIMIT = 60
const recentImages = []

/** 记一张收到的图片。 */
function rememberImage(item) {
  recentImages.push(item)
  while (recentImages.length > RECENT_LIMIT) recentImages.shift()
}

/**
 * 取最近收到的图片。
 *
 * @param {number} [index=1] 1 = 最近一张，2 = 倒数第二张，以此类推
 * @returns {object|null} { path, url, uin, name, at }
 */
export function recentImage(index = 1) {
  const n = Math.max(1, Number(index) || 1)
  const item = recentImages[recentImages.length - n]
  return item ?? null
}

/** 最近收到的图片列表（新的在前）。 */
export function listRecentImages(limit = 10) {
  const n = Math.max(1, Math.min(RECENT_LIMIT, Number(limit) || 10))
  return recentImages.slice(-n).reverse()
}

/**
 * 把消息里的图片下载下来：存进 DSH 附件库（AI 能看）+ 落一份副本（人能翻）。
 * 传进来的是一条条消息对象（{ message: [段] }），真正要扫的是里面的段数组。
 * 任何一步失败都只记日志、返回空 —— 文本里已有 [图片] 占位，主链路不受影响。
 */
/**
 * 下载一张图片并嗅探媒体类型。
 * @param {string} url 图片直链
 * @param {object} config 插件配置
 * @returns {Promise<{data:Uint8Array,mediaType:string}>}
 */
async function downloadImage(url, config) {
  // QQ 图片链接带 rkey 有时效，拿到就得立刻下载。
  // 必须带超时：这里卡住会连坐整个私聊轮询链（自调度循环等它跑完）。
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(Math.max(5000, Number(config.requestTimeoutMs) * 2 || 16000))
  })
  if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`)
  const data = new Uint8Array(await response.arrayBuffer())
  const mediaType = sniffImageMediaType(data)
  if (mediaType === null) throw new Error(`认不出的图片格式（${data.length} 字节）`)
  return { data, mediaType }
}

/**
 * 历史/上下文消息里的图片 URL 可能已经过 rkey 有效期；失败时用 get_msg
 * 重新取一次，拿同一张图的新直链。
 * @param {object} item 消息对象（带 message_id）
 * @param {{file:string,url:string}} seg 原图片段
 * @param {number} index 图片在消息里的序号
 * @returns {Promise<string>} 新 URL；取不到返回空串
 */
async function freshImageUrl(item, seg, index) {
  const rawId = item?.message_id ?? item?.messageId ?? item?.id
  const messageId = Number(rawId)
  if (!Number.isFinite(messageId) || messageId === 0) return ''
  try {
    const result = await callOneBot({ action: 'get_msg', params: { message_id: messageId } })
    if (result?.retcode !== 0) return ''
    const segments = imageSegmentsOf(result.data?.message)
    const matched = segments.find((candidate) => candidate.file !== '' && candidate.file === seg.file) ?? segments[index]
    return String(matched?.url ?? '')
  } catch {
    return ''
  }
}

export async function buildImageBlocks(ctx, messages, options = {}) {
  const blocks = []
  const config = getConfig()
  let attachments = null
  try {
    attachments = serviceOf(ctx, 'attachments')
  } catch {
    attachments = null
  }
  const canAttach = attachments !== undefined && attachments !== null && typeof attachments.saveImages === 'function'
  const segmentsOf = (item) => imageSegmentsOf(Array.isArray(item) ? item : item?.message)
  if (!canAttach && messages.some((item) => segmentsOf(item).length > 0)) {
    note('image', 'attachments 服务不可用，图片只存副本，AI 侧退化成 [图片] 占位')
  }
  for (const item of messages) {
    const uin = String(item?.sender?.user_id ?? '')
    const segments = segmentsOf(item)
    for (let index = 0; index < segments.length; index += 1) {
      const seg = segments[index]
      try {
        let downloaded
        try {
          downloaded = await downloadImage(seg.url, config)
        } catch (firstError) {
          // 上下文/历史图片的 rkey 可能已过期：先问协议端要新 URL，再重试一次。
          const fresh = await freshImageUrl(item, seg, index)
          if (fresh === '' || fresh === seg.url) throw firstError
          note('image', `图片 URL 过期，已用 get_msg 刷新后重试（${seg.file || 'unknown'}）`)
          downloaded = await downloadImage(fresh, config)
        }
        if (options.saveCopy !== false) saveImageCopy(downloaded.data, downloaded.mediaType, seg, uin)
        if (!canAttach) continue
        const refs = await attachments.saveImages([{ data: downloaded.data, mediaType: downloaded.mediaType, name: seg.file !== '' ? seg.file : undefined }])
        for (const ref of refs) blocks.push({ type: 'image', attachment: ref })
      } catch (error) {
        note('image', `图片入库失败（${seg.file || seg.url.slice(0, 60)}）：${error instanceof Error ? error.message : error}`)
      }
    }
  }
  return blocks
}
