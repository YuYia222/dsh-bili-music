/**
 * Host half of the Bilibili music sidebar.
 *
 * It owns every network call that needs a Bilibili login or a Referer header,
 * and exposes them to the Client half as same-origin JSON routes under
 * /bili-music/api. Audio is streamed through /bili-music/api/stream so the
 * browser never has to send a Referer it is not allowed to set.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, createReadStream, createWriteStream } from 'node:fs'
import { createRequire } from 'node:module'
import { chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile, appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable, PassThrough, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const require = createRequire(import.meta.url)
const qrcode = require('./qrcode.cjs')

export const inject = ['webServer']

const API = 'https://api.bilibili.com'
const PASSPORT = 'https://passport.bilibili.com'
const REFERER = 'https://www.bilibili.com/'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
const PREFIX = '/bili-music/api'
const STREAM = '/bili-music/api/stream'
const CREDENTIAL_KEY = 'dsh-bili-music/session'
const DATA_DIR = join(homedir(), '.dsh-bili-music')
const SESSION_FILE = join(DATA_DIR, 'session.json')
const LIBRARY_FILE = join(DATA_DIR, 'library.json')
const TASKS_FILE = join(DATA_DIR, 'download-tasks.json')
const TRACE_FILE = join(DATA_DIR, 'trace.log')

function chooseMediaRoot() {
  const custom = (process.env.DSH_BILI_MUSIC_DIR ?? '').trim()
  if (custom !== '') return custom
  // 用户把媒体放在 F 盘；存在这个目录时优先用它，不把音频塞进 C 盘用户目录。
  if (process.platform === 'win32') {
    try {
      if (existsSync('F:\\deepSeekHarness\\另一个我')) return 'F:\\deepSeekHarness\\另一个我\\B站音乐'
    } catch {
      // Fall through to the portable default.
    }
  }
  return join(homedir(), 'Downloads', 'B站音乐')
}

const MEDIA_ROOT = chooseMediaRoot()
const CACHE_DIR = join(MEDIA_ROOT, 'cache')
const DOWNLOAD_DIR = join(MEDIA_ROOT, 'downloads')
const CACHE_TTL = 24 * 60 * 60 * 1000
const CACHE_CLEAN_INTERVAL = 30 * 60 * 1000

const WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

const md5 = (text) => createHash('md5').update(text).digest('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const absolute = (url) => (typeof url === 'string' && url.startsWith('//') ? `https:${url}` : url)

class ApiError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(payload)
}

function cookieHeader(session) {
  const names = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']
  return names.filter((name) => session?.[name]).map((name) => `${name}=${session[name]}`).join('; ')
}

function baseHeaders(session, extra = {}) {
  const headers = {
    'user-agent': UA,
    referer: REFERER,
    origin: 'https://www.bilibili.com',
    'accept-language': 'zh-CN,zh;q=0.9',
    ...extra,
  }
  if (session !== null) {
    const cookie = cookieHeader(session)
    if (cookie !== '') headers.cookie = cookie
  }
  return headers
}

async function fetchJsonRaw(url, { session = null, headers = {}, timeout = 15000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeout)
  try {
    const response = await fetch(url, { headers: baseHeaders(session, headers), signal: controller.signal, redirect: 'follow' })
    clearTimeout(timer)
    const text = await response.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new ApiError(`B站返回了非 JSON 内容（HTTP ${response.status}）`, 502)
    }
    if (!response.ok && body.code === undefined) {
      throw new ApiError(`B站请求失败（HTTP ${response.status}）`, 502)
    }
    return { body, response }
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error.name === 'AbortError') throw new ApiError('B站请求超时，请稍后重试', 504)
    throw new ApiError(`无法连接 B站：${error.message}`, 502)
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJson(url, options = {}) {
  return (await fetchJsonRaw(url, options)).body
}

function createState(ctx) {
  return {
    session: null,
    me: null,
    meAt: 0,
    wbi: null,
    cid: new Map(),
    audio: new Map(),
    lyrics: new Map(),
    restored: null,
    library: null,
    librarySaving: Promise.resolve(),
    downloadTasks: new Map(),
    downloadQueue: [],
    downloadRunning: false,
    tasksReady: null,
    tasksSaveTimer: undefined,
  }
}

function usableSession(value) {
  return value !== null && typeof value === 'object'
    && typeof value.SESSDATA === 'string' && value.SESSDATA.trim() !== ''
}

function sessionSavedAt(value) {
  const at = Number(value?.savedAt)
  return Number.isFinite(at) && at > 0 ? at : 0
}

async function readCredentialSession(ctx) {
  const credentials = ctx.get('credentials')
  if (credentials?.readRecord === undefined) return null
  try {
    const record = await credentials.readRecord(CREDENTIAL_KEY)
    return usableSession(record?.payload) ? record.payload : null
  } catch {
    return null
  }
}

async function readFileSession() {
  try {
    const value = JSON.parse(await readFile(SESSION_FILE, 'utf8'))
    return usableSession(value) ? value : null
  } catch {
    return null
  }
}

async function persistSessionFile(session) {
  try {
    await mkdir(DATA_DIR, { recursive: true })
    await writeFile(SESSION_FILE, JSON.stringify(session), 'utf8')
    await chmod(SESSION_FILE, 0o600).catch(() => {})
  } catch {
    // The credential store may still have it; never fail a login over the backup.
  }
}

async function loadSession(ctx, state) {
  // The host can start plugins before every service is mounted, so retry a few
  // times instead of giving up on the first missing readRecord().
  let best = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [credential, file] = await Promise.all([readCredentialSession(ctx), readFileSession()])
    if (credential !== null && file !== null) {
      best = sessionSavedAt(file) > sessionSavedAt(credential) ? file : credential
    } else {
      best = credential ?? file
    }
    if (best !== null) break
    await sleep([150, 300, 600][attempt] ?? 0)
  }
  if (best !== null) {
    if (sessionSavedAt(best) === 0) best = { ...best, savedAt: Date.now() }
    await persistSessionFile(best)
  }
  return best
}

async function saveSession(ctx, state, session) {
  const value = { ...session, savedAt: Date.now() }
  state.session = value
  state.me = null
  state.meAt = 0
  state.wbi = null
  // Always keep the file copy: it is the fallback if the credential store is
  // slow, locked or reset on the next app start.
  await persistSessionFile(value)
  const credentials = ctx.get('credentials')
  if (credentials?.modifyRecord !== undefined) {
    try {
      await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'grant', payload: value }))
    } catch {
      // The file above is enough.
    }
  }
}

async function clearSession(ctx, state) {
  state.session = null
  state.me = null
  state.meAt = 0
  state.wbi = null
  const credentials = ctx.get('credentials')
  if (credentials?.deleteRecord !== undefined) {
    try {
      await credentials.deleteRecord(CREDENTIAL_KEY)
    } catch {
      // Ignore: the file fallback is removed below too.
    }
  }
  try {
    await writeFile(SESSION_FILE, '{}', 'utf8')
    await chmod(SESSION_FILE, 0o600).catch(() => {})
  } catch {
    // Nothing to remove.
  }
}

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function normalizeTrack(input) {
  if (input === null || typeof input !== 'object') throw new ApiError('歌曲信息不完整', 400)
  const bvid = cleanText(input.bvid, 24)
  if (!/^BV[0-9A-Za-z]{8,}$/.test(bvid)) throw new ApiError('歌曲 bvid 不合法', 400)
  const mid = Number(input.mid)
  const created = Number(input.created)
  const play = Number(input.play)
  return {
    bvid,
    title: cleanText(input.title, 300) || bvid,
    author: cleanText(input.author, 100),
    mid: Number.isFinite(mid) && mid > 0 ? mid : 0,
    face: cleanText(input.face, 600),
    cover: cleanText(input.cover, 600),
    duration: cleanText(input.duration, 20),
    created: Number.isFinite(created) && created > 0 ? created : 0,
    play: Number.isFinite(play) && play > 0 ? play : 0,
  }
}

function cleanPlaylistName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (name === '') throw new ApiError('请输入歌单名称', 400)
  return name.slice(0, 40)
}

function emptyLibrary() {
  return { favorites: [], playlists: [] }
}

async function loadLibrary() {
  let parsed
  try {
    parsed = JSON.parse(await readFile(LIBRARY_FILE, 'utf8'))
  } catch {
    return emptyLibrary()
  }
  const favorites = []
  for (const item of Array.isArray(parsed?.favorites) ? parsed.favorites : []) {
    try {
      favorites.push(normalizeTrack(item))
    } catch {
      // Skip entries written by an older or broken version.
    }
    if (favorites.length >= 500) break
  }
  const playlists = []
  for (const item of Array.isArray(parsed?.playlists) ? parsed.playlists : []) {
    if (item === null || typeof item !== 'object') continue
    const id = cleanText(item.id, 60)
    const name = cleanText(item.name, 40)
    if (id === '' || name === '') continue
    const tracks = []
    for (const track of Array.isArray(item.tracks) ? item.tracks : []) {
      try {
        tracks.push(normalizeTrack(track))
      } catch {
        // Skip broken entries.
      }
      if (tracks.length >= 500) break
    }
    const createdAt = Number(item.createdAt)
    playlists.push({ id, name, tracks, createdAt: Number.isFinite(createdAt) ? createdAt : Date.now() })
    if (playlists.length >= 50) break
  }
  return { favorites, playlists }
}

async function ensureLibrary(state) {
  if (state.library === null) state.library = await loadLibrary()
  return state.library
}

function saveLibrary(state) {
  const snapshot = JSON.stringify(state.library)
  state.librarySaving = state.librarySaving.then(async () => {
    await mkdir(DATA_DIR, { recursive: true })
    const temp = `${LIBRARY_FILE}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(temp, snapshot, 'utf8')
    await chmod(temp, 0o600).catch(() => {})
    await rename(temp, LIBRARY_FILE)
  }).catch(() => {
    // Keep the in-memory library usable even if the disk write failed.
  })
  return state.librarySaving
}

function playlistById(library, value) {
  const id = cleanText(value, 60)
  const playlist = library.playlists.find((item) => item.id === id)
  if (playlist === undefined) throw new ApiError('歌单不存在', 404)
  return playlist
}

async function biliGet(state, path, params = {}, { signed = false, retryRisk = true, timeout } = {}) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) query.set(key, String(value))
  }
  let url
  if (signed) {
    const mixin = await wbiMixin(state)
    const wts = Math.floor(Date.now() / 1000)
    query.set('wts', String(wts))
    const pairs = [...query.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value.replace(/[!'()*]/g, ''))}`)
    const base = pairs.join('&')
    url = `${API}${path}?${base}&w_rid=${md5(base + mixin)}`
  } else {
    const base = query.toString()
    url = base === '' ? `${API}${path}` : `${API}${path}?${base}`
  }
  const body = await fetchJson(url, { session: state.session, timeout })
  if (body.code === -101) {
    state.me = null
    throw new ApiError('B站登录已过期，请重新扫码登录', 401)
  }
  if (signed && retryRisk && [412, -352, -799].includes(body.code)) {
    state.wbi = null
    await sleep(350)
    return biliGet(state, path, params, { signed, retryRisk: false, timeout })
  }
  return body
}

async function wbiMixin(state) {
  if (state.wbi !== null && Date.now() - state.wbi.at < 8 * 60 * 1000) return state.wbi.mixin
  const body = await fetchJson(`${API}/x/web-interface/nav`, { session: state.session })
  const img = body?.data?.wbi_img?.img_url
  const sub = body?.data?.wbi_img?.sub_url
  if (typeof img !== 'string' || typeof sub !== 'string') throw new ApiError('无法获取 WBI 签名密钥', 502)
  const name = (url) => url.split('/').pop().split('.')[0]
  const raw = name(img) + name(sub)
  const mixin = WBI_MIXIN.map((index) => raw[index] ?? '').join('').slice(0, 32)
  state.wbi = { mixin, at: Date.now() }
  return mixin
}

function sessionExpiry(session) {
  const raw = typeof session?.SESSDATA === 'string' ? session.SESSDATA : ''
  if (raw === '') return null
  try {
    const stamp = Number(decodeURIComponent(raw).split(',')[1])
    return Number.isFinite(stamp) && stamp > 0 ? stamp * 1000 : null
  } catch {
    return null
  }
}

async function getMe(state, { force = false } = {}) {
  if (!force && state.me !== null && Date.now() - state.meAt < 60 * 1000) return state.me
  if (state.session === null) return null
  let body = await fetchJson(`${API}/x/web-interface/nav`, { session: state.session })
  // B站 occasionally answers -101 for a valid cookie on a cold connection;
  // one short retry avoids dumping the user back onto the login card.
  if (body.code === -101 || body?.data?.isLogin !== true) {
    await sleep(500)
    body = await fetchJson(`${API}/x/web-interface/nav`, { session: state.session })
  }
  if (body.code === -101 || body?.data?.isLogin !== true) {
    state.me = null
    return null
  }
  state.me = {
    mid: body.data.mid,
    uname: body.data.uname,
    face: absolute(body.data.face),
    level: body.data.level_info?.current_level ?? 0,
  }
  state.meAt = Date.now()
  return state.me
}

function requireLogin(state) {
  if (state.session === null) throw new ApiError('请先扫码登录 B站', 401)
}

async function following(state, page, pageSize) {
  requireLogin(state)
  const me = await getMe(state)
  if (me === null) throw new ApiError('请先扫码登录 B站', 401)
  const body = await biliGet(state, '/x/relation/followings', {
    vmid: me.mid, pn: page, ps: pageSize, order: 'desc', order_type: 'attention',
  })
  if (body.code !== 0) throw new ApiError(body.message || '读取关注列表失败', 502)
  const list = body.data?.list ?? []
  return {
    items: list.map((item) => ({
      mid: item.mid,
      uname: item.uname,
      face: absolute(item.face),
      sign: item.sign ?? '',
    })),
    total: body.data?.total ?? list.length,
  }
}

async function upVideos(state, mid, page, pageSize) {
  requireLogin(state)
  const params = { mid, pn: page, ps: pageSize, order: 'pubdate', platform: 'web', web_location: 1550101 }
  let body = await biliGet(state, '/x/space/wbi/arc/search', params, { signed: true })
  if (body.code !== 0) {
    body = await biliGet(state, '/x/space/arc/search', {
      mid, pn: page, ps: pageSize, order: 'pubdate',
    })
  }
  if (body.code !== 0) {
    if (body.code === -404) throw new ApiError('这个 UP 主不存在或已注销', 404)
    throw new ApiError(body.message || '读取 UP 投稿失败', 502)
  }
  const vlist = body.data?.list?.vlist ?? []
  const count = body.data?.page?.count ?? vlist.length
  return {
    items: vlist.map((item) => ({
      bvid: item.bvid,
      title: item.title,
      cover: absolute(item.pic),
      author: item.author ?? '',
      duration: item.length ?? '',
      created: item.created ?? 0,
    })),
    total: count,
  }
}

async function favoriteFolders(state) {
  requireLogin(state)
  const me = await getMe(state)
  if (me === null) throw new ApiError('请先扫码登录 B站', 401)
  const body = await biliGet(state, '/x/v3/fav/folder/created/list-all', {
    up_mid: me.mid, web_location: 333.1387,
  })
  if (body.code !== 0) throw new ApiError(body.message || '读取收藏夹失败', 502)
  return {
    items: (body.data?.list ?? []).map((folder) => ({
      id: folder.id,
      title: folder.title,
      count: folder.media_count ?? 0,
      cover: absolute(folder.cover ?? ''),
    })),
  }
}

async function favoriteItems(state, mediaId, page, pageSize) {
  requireLogin(state)
  const body = await biliGet(state, '/x/v3/fav/resource/list', {
    media_id: mediaId, pn: page, ps: pageSize, platform: 'web', web_location: 333.1387,
  })
  if (body.code !== 0) throw new ApiError(body.message || '读取收藏内容失败', 502)
  const medias = (body.data?.medias ?? []).filter((item) => item.type === 2 && typeof item.bvid === 'string')
  return {
    items: medias.map((item) => ({
      bvid: item.bvid,
      title: item.title,
      cover: absolute(item.cover),
      author: item.upper?.name ?? '',
      duration: item.duration ?? '',
      created: item.pubtime ?? 0,
    })),
    more: body.data?.has_more === true,
    total: body.data?.info?.media_count ?? medias.length,
  }
}

function plainText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim()
}

function secondsText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return typeof value === 'string' ? value : ''
  const total = Math.round(value)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

function durationLabel(value) {
  if (typeof value === 'number') return secondsText(value)
  if (typeof value !== 'string') return ''
  const match = /^(\d+):(\d{1,2})$/.exec(value.trim())
  if (match === null) return value
  return `${match[1]}:${match[2].padStart(2, '0')}`
}

async function searchVideos(state, keyword, page) {
  const body = await biliGet(state, '/x/web-interface/wbi/search/type', {
    search_type: 'video', keyword, page, page_size: 20, order: 'totalrank',
  }, { signed: true })
  if (body.code !== 0) throw new ApiError(body.message || '搜索失败', 502)
  const result = Array.isArray(body.data?.result) ? body.data.result : []
  const items = result
    .filter((item) => item !== null && typeof item.bvid === 'string' && item.bvid !== '')
    .map((item) => ({
      bvid: item.bvid,
      title: plainText(item.title),
      author: item.author ?? '',
      mid: item.mid ?? 0,
      face: '',
      cover: absolute(item.pic),
      duration: durationLabel(item.duration),
      created: item.pubdate ?? 0,
      play: item.play ?? 0,
    }))
  const pages = Number(body.data?.numPages ?? 0)
  return { items, more: pages > page, total: Number(body.data?.numResults ?? items.length) }
}

async function popularVideos(state, page) {
  const body = await biliGet(state, '/x/web-interface/popular', { pn: page, ps: 20 })
  if (body.code !== 0) throw new ApiError(body.message || '读取热门视频失败', 502)
  const list = Array.isArray(body.data?.list) ? body.data.list : []
  return {
    items: list.map((item) => ({
      bvid: item.bvid,
      title: plainText(item.title),
      author: item.owner?.name ?? '',
      mid: item.owner?.mid ?? 0,
      face: absolute(item.owner?.face ?? ''),
      cover: absolute(item.pic),
      duration: secondsText(item.duration),
      created: item.pubdate ?? 0,
      play: item.stat?.view ?? 0,
    })),
    more: body.data?.no_more !== true,
    total: body.data?.total ?? list.length,
  }
}

async function resolveCid(state, bvid) {
  const cached = state.cid.get(bvid)
  if (cached !== undefined && Date.now() - cached.at < 24 * 60 * 60 * 1000) return cached.cid
  const body = await biliGet(state, '/x/player/pagelist', { bvid })
  if (body.code !== 0 || !Array.isArray(body.data) || body.data.length === 0) {
    throw new ApiError(body.message || '无法读取视频分P信息', 502)
  }
  const cid = body.data[0].cid
  state.cid.set(bvid, { cid, at: Date.now() })
  return cid
}

async function resolveAudioUrl(state, bvid, cid) {
  const key = `${bvid}:${cid}`
  const cached = state.audio.get(key)
  if (cached !== undefined && Date.now() - cached.at < 30 * 60 * 1000) return cached.url
  const body = await biliGet(state, '/x/player/wbi/playurl', {
    bvid, cid, fnval: 4048, fnver: 0, fourk: 1, qn: 0,
  }, { signed: true })
  if (body.code !== 0) throw new ApiError(body.message || '无法解析音频地址', 502)
  const audios = Array.isArray(body.data?.dash?.audio) ? body.data.dash.audio : []
  const rank = (item) => ({ 30280: 3, 30232: 2, 30216: 1 }[item.id] ?? 0) * 1e9 + (item.bandwidth ?? 0)
  audios.sort((a, b) => rank(b) - rank(a))
  const url = audios[0]?.baseUrl ?? audios[0]?.base_url ?? body.data?.durl?.[0]?.url
  if (typeof url !== 'string' || url === '') throw new ApiError('这个视频没有可播放的音频流', 404)
  state.audio.set(key, { url, at: Date.now() })
  return url
}

async function videoLyrics(state, bvid, cid) {
  requireLogin(state)
  const realCid = cid > 0 ? cid : await resolveCid(state, bvid)
  const key = `${bvid}:${realCid}`
  const cached = state.lyrics.get(key)
  if (cached !== undefined && Date.now() - cached.at < 30 * 60 * 1000) return cached.value
  const body = await biliGet(state, '/x/player/wbi/v2', { bvid, cid: realCid }, { signed: true })
  if (body.code !== 0) throw new ApiError(body.message || '读取字幕失败', 502)
  const subtitles = Array.isArray(body.data?.subtitle?.subtitles) ? body.data.subtitle.subtitles : []
  if (subtitles.length === 0) {
    const empty = { items: [], language: '', message: '这个视频没有字幕' }
    state.lyrics.set(key, { value: empty, at: Date.now() })
    return empty
  }
  const preferred = subtitles.find((item) => ['zh-Hans', 'zh-CN', 'ai-zh'].includes(item.lan))
    ?? subtitles.find((item) => String(item.lan ?? '').startsWith('zh'))
    ?? subtitles[0]
  const url = absolute(preferred?.subtitle_url ?? '')
  if (typeof url !== 'string' || url === '') {
    return { items: [], language: preferred?.lan_doc ?? '', message: '这个视频没有可用的字幕' }
  }
  const subtitle = await fetchJson(url, { timeout: 12000 })
  const items = (Array.isArray(subtitle?.body) ? subtitle.body : [])
    .map((item) => ({
      time: Number(item.from),
      text: plainText(item.content ?? ''),
    }))
    .filter((item) => Number.isFinite(item.time) && item.time >= 0 && item.text !== '')
  const value = { items, language: preferred.lan_doc ?? preferred.lan ?? '' }
  state.lyrics.set(key, { value, at: Date.now() })
  return value
}

async function ensureMediaDirs() {
  await mkdir(CACHE_DIR, { recursive: true })
  await mkdir(DOWNLOAD_DIR, { recursive: true })
}

function safeTitle(value, bvid) {
  const cleaned = String(value ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 72)
  return cleaned === '' ? bvid : cleaned
}

function downloadNameFor(title, bvid) {
  return `${safeTitle(title, bvid)} [${bvid}].m4a`
}

function downloadPathFor(title, bvid) {
  return join(DOWNLOAD_DIR, downloadNameFor(title, bvid))
}

function parseDownloadName(name) {
  const match = /^(.*) \[(BV[0-9A-Za-z]{8,})\]\.m4a$/.exec(name)
  if (match === null) return null
  return { title: match[1], bvid: match[2] }
}

async function fileInfo(file) {
  try {
    const info = await stat(file)
    return info.isFile() ? info : null
  } catch {
    return null
  }
}

async function findDownload(bvid) {
  let entries = []
  try {
    entries = await readdir(DOWNLOAD_DIR, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const parsed = parseDownloadName(entry.name)
    if (parsed === null || parsed.bvid.toUpperCase() !== bvid.toUpperCase()) continue
    const file = join(DOWNLOAD_DIR, entry.name)
    const info = await fileInfo(file)
    if (info === null) continue
    return { bvid: parsed.bvid, title: parsed.title, file, bytes: info.size, at: Math.round(info.mtimeMs) }
  }
  return null
}

async function cacheInfo(bvid) {
  const file = join(CACHE_DIR, `${bvid}.m4a`)
  const info = await fileInfo(file)
  if (info === null) return null
  if (Date.now() - info.mtimeMs > CACHE_TTL) {
    await unlink(file).catch(() => {})
    return null
  }
  return { file, bytes: info.size, mtime: info.mtimeMs }
}

async function touchMediaFile(file) {
  const now = new Date()
  await utimes(file, now, now).catch(() => {})
}

async function cleanupCache() {
  let entries = []
  try {
    entries = await readdir(CACHE_DIR, { withFileTypes: true })
  } catch {
    return { removed: 0, bytes: 0 }
  }
  const now = Date.now()
  let removed = 0
  let bytes = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const file = join(CACHE_DIR, entry.name)
    const info = await fileInfo(file)
    if (info === null) continue
    const isPartial = entry.name.endsWith('.part')
    const age = now - info.mtimeMs
    if (age > (isPartial ? 60 * 60 * 1000 : CACHE_TTL)) {
      await unlink(file).catch(() => {})
      removed += 1
      bytes += info.size
    }
  }
  return { removed, bytes }
}

async function mediaStatus() {
  let downloadFiles = []
  let cacheFiles = []
  try {
    downloadFiles = await readdir(DOWNLOAD_DIR, { withFileTypes: true })
  } catch {
    // Directory is created lazily.
  }
  try {
    cacheFiles = await readdir(CACHE_DIR, { withFileTypes: true })
  } catch {
    // Directory is created lazily.
  }
  const downloads = []
  for (const entry of downloadFiles) {
    if (!entry.isFile()) continue
    const parsed = parseDownloadName(entry.name)
    if (parsed === null) continue
    const info = await fileInfo(join(DOWNLOAD_DIR, entry.name))
    if (info === null) continue
    downloads.push({
      bvid: parsed.bvid, title: parsed.title, file: join(DOWNLOAD_DIR, entry.name),
      bytes: info.size, at: Math.round(info.mtimeMs),
    })
  }
  downloads.sort((a, b) => b.at - a.at)
  let cacheCount = 0
  let cacheBytes = 0
  for (const entry of cacheFiles) {
    if (!entry.isFile() || !entry.name.endsWith('.m4a')) continue
    const info = await fileInfo(join(CACHE_DIR, entry.name))
    if (info === null) continue
    if (Date.now() - info.mtimeMs > CACHE_TTL) {
      await unlink(join(CACHE_DIR, entry.name)).catch(() => {})
      continue
    }
    cacheCount += 1
    cacheBytes += info.size
  }
  return {
    root: MEDIA_ROOT,
    cachePath: CACHE_DIR,
    downloadPath: DOWNLOAD_DIR,
    cacheTtlMs: CACHE_TTL,
    downloads,
    cache: { count: cacheCount, bytes: cacheBytes },
  }
}

async function clearCacheFiles() {
  let entries = []
  try {
    entries = await readdir(CACHE_DIR, { withFileTypes: true })
  } catch {
    return { removed: 0, bytes: 0 }
  }
  let removed = 0
  let bytes = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const file = join(CACHE_DIR, entry.name)
    const info = await fileInfo(file)
    if (info === null) continue
    await unlink(file).catch(() => {})
    removed += 1
    bytes += info.size
  }
  return { removed, bytes }
}

function openMediaFolder() {
  const target = DOWNLOAD_DIR
  let command
  let args
  if (process.platform === 'win32') {
    command = 'explorer.exe'
    args = [target]
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = [target]
  } else {
    command = 'xdg-open'
    args = [target]
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {})
  child.unref()
}

async function serveLocalFile(req, res, file) {
  const info = await fileInfo(file)
  if (info === null) throw new ApiError('本地文件不存在', 404)
  const total = info.size
  res.setHeader('accept-ranges', 'bytes')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-type', 'audio/mp4')
  const range = req.headers.range
  if (range !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
    let start
    let end
    if (match === null) {
      res.statusCode = 416
      res.setHeader('content-range', `bytes */${total}`)
      res.end()
      return
    }
    if (match[1] === '') {
      const suffix = Number(match[2])
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.statusCode = 416
        res.setHeader('content-range', `bytes */${total}`)
        res.end()
        return
      }
      start = Math.max(0, total - suffix)
      end = total - 1
    } else {
      start = Number(match[1])
      end = match[2] === '' ? total - 1 : Number(match[2])
      if (end >= total) end = total - 1
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
      res.statusCode = 416
      res.setHeader('content-range', `bytes */${total}`)
      res.end()
      return
    }
    res.statusCode = 206
    res.setHeader('content-range', `bytes ${start}-${end}/${total}`)
    res.setHeader('content-length', String(end - start + 1))
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(file, { start, end })
    stream.on('error', () => { res.destroy() })
    stream.pipe(res)
  } else {
    res.statusCode = 200
    res.setHeader('content-length', String(total))
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(file)
    stream.on('error', () => { res.destroy() })
    stream.pipe(res)
  }
  await touchMediaFile(file)
}

function serializeDownloadTask(task) {
  return {
    id: task.id,
    bvid: task.bvid,
    title: task.title,
    author: task.author,
    status: task.status,
    received: task.received,
    total: task.total,
    error: task.error,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
  }
}

function pruneDownloadTasks(state) {
  const tasks = [...state.downloadTasks.values()]
  const finished = tasks
    .filter((task) => task.status === 'done' || task.status === 'error')
    .sort((left, right) => right.finishedAt - left.finishedAt)
  for (const task of finished.slice(30)) state.downloadTasks.delete(task.id)
}

function scheduleDownloadTasksSave(state) {
  if (state.tasksSaveTimer !== undefined) clearTimeout(state.tasksSaveTimer)
  state.tasksSaveTimer = setTimeout(() => {
    state.tasksSaveTimer = undefined
    saveDownloadTasks(state).catch(() => {})
  }, 200)
  state.tasksSaveTimer.unref?.()
}

async function saveDownloadTasks(state) {
  await mkdir(DATA_DIR, { recursive: true })
  const tasks = [...state.downloadTasks.values()]
    .sort((left, right) => right.startedAt - left.startedAt)
    .map(serializeDownloadTask)
  const temp = `${TASKS_FILE}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify({ version: 1, tasks }, null, 2), 'utf8')
  await rename(temp, TASKS_FILE)
}

// 下载列表不能只活在内存里：DSH 更新/重启后要能从磁盘恢复。
// 同时扫描 downloads/ 目录，把旧版本没有写进任务文件的已下载歌曲补回来。
async function loadDownloadTasks(state) {
  await ensureMediaDirs()
  let stored = []
  try {
    const value = JSON.parse(await readFile(TASKS_FILE, 'utf8'))
    if (Array.isArray(value?.tasks)) stored = value.tasks
  } catch {
    // 第一次运行，或任务文件被用户删掉；下面靠下载目录恢复。
  }
  for (const raw of stored.slice(0, 80)) {
    if (raw === null || typeof raw !== 'object') continue
    const bvid = String(raw.bvid ?? '')
    if (!/^BV[0-9A-Za-z]{8,}$/.test(bvid)) continue
    const status = ['queued', 'running', 'done', 'error'].includes(raw.status) ? raw.status : 'error'
    const task = {
      id: String(raw.id ?? '').slice(0, 80) || `stored:${bvid}`,
      bvid,
      cid: Number(raw.cid) > 0 ? Number(raw.cid) : 0,
      title: safeTitle(raw.title, bvid),
      author: String(raw.author ?? '').slice(0, 80),
      status,
      received: Number(raw.received) > 0 ? Number(raw.received) : 0,
      total: Number(raw.total) > 0 ? Number(raw.total) : 0,
      error: String(raw.error ?? '').slice(0, 300),
      startedAt: Number(raw.startedAt) > 0 ? Number(raw.startedAt) : Date.now(),
      finishedAt: Number(raw.finishedAt) > 0 ? Number(raw.finishedAt) : 0,
    }
    if (task.status === 'queued' || task.status === 'running') {
      task.status = 'error'
      task.error = 'DSH 重启，下载任务已中断'
      task.finishedAt = task.finishedAt || Date.now()
    }
    state.downloadTasks.set(task.id, task)
  }

  let entries = []
  try {
    entries = await readdir(DOWNLOAD_DIR, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const parsed = parseDownloadName(entry.name)
    if (parsed === null) continue
    const info = await fileInfo(join(DOWNLOAD_DIR, entry.name))
    if (info === null) continue
    const existing = [...state.downloadTasks.values()].find((task) => task.bvid === parsed.bvid)
    if (existing !== undefined) {
      existing.status = 'done'
      existing.title = parsed.title
      existing.author = existing.author || '本地文件'
      existing.received = info.size
      existing.total = info.size
      existing.error = ''
      existing.finishedAt = Math.round(info.mtimeMs)
      continue
    }
    state.downloadTasks.set(`disk:${parsed.bvid}`, {
      id: `disk:${parsed.bvid}`,
      bvid: parsed.bvid,
      cid: 0,
      title: parsed.title,
      author: '本地文件',
      status: 'done',
      received: info.size,
      total: info.size,
      error: '',
      startedAt: Math.round(info.mtimeMs),
      finishedAt: Math.round(info.mtimeMs),
    })
  }

  // 已下载任务如果文件被用户从资源管理器删掉，就不要再显示。
  for (const task of [...state.downloadTasks.values()]) {
    if (task.status !== 'done') continue
    if (await findDownload(task.bvid) === null) state.downloadTasks.delete(task.id)
  }
  // 同一首歌失败后重试会留下多条任务；恢复时按 bvid 只保留最新一条，避免列表重复。
  const newest = new Map()
  for (const task of state.downloadTasks.values()) {
    const previous = newest.get(task.bvid)
    if (previous === undefined || task.startedAt > previous.startedAt) newest.set(task.bvid, task)
  }
  for (const task of [...state.downloadTasks.values()]) {
    if (newest.get(task.bvid) !== task) state.downloadTasks.delete(task.id)
  }
  pruneDownloadTasks(state)
  await saveDownloadTasks(state).catch(() => {})
}

function createDownloadTask(state, data) {
  const running = [...state.downloadTasks.values()].find((task) => task.bvid === data.bvid && (task.status === 'queued' || task.status === 'running'))
  if (running !== undefined) return running
  const task = {
    id: randomUUID(),
    bvid: data.bvid,
    cid: data.cid,
    title: safeTitle(data.title, data.bvid),
    author: String(data.author ?? '').slice(0, 80),
    status: 'queued',
    received: 0,
    total: 0,
    error: '',
    startedAt: Date.now(),
    finishedAt: 0,
  }
  state.downloadTasks.set(task.id, task)
  pruneDownloadTasks(state)
  scheduleDownloadTasksSave(state)
  return task
}

async function pumpDownloadQueue(state) {
  if (state.downloadRunning) return
  state.downloadRunning = true
  try {
    while (state.downloadQueue.length > 0) {
      const task = state.downloadQueue.shift()
      if (task === undefined || task.status !== 'queued') continue
      task.status = 'running'
      task.startedAt = Date.now()
      scheduleDownloadTasksSave(state)
      try {
        const item = await downloadAudio(state, task.bvid, task.cid, task.title, task)
        task.status = 'done'
        task.received = item.bytes
        task.total = item.bytes
        task.finishedAt = Date.now()
      } catch (error) {
        task.status = 'error'
        task.error = error instanceof Error ? error.message : String(error)
        task.finishedAt = Date.now()
      }
      scheduleDownloadTasksSave(state)
    }
  } finally {
    state.downloadRunning = false
    if (state.downloadQueue.length > 0) pumpDownloadQueue(state).catch(() => {})
  }
}

function enqueueDownload(state, data) {
  const task = createDownloadTask(state, data)
  if (task.status === 'queued' && !state.downloadQueue.includes(task)) {
    state.downloadQueue.push(task)
    pumpDownloadQueue(state).catch(() => {})
  }
  return task
}

async function waitForDownloadTask(state, task) {
  while (task.status === 'queued' || task.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  if (task.status === 'error') throw new ApiError(task.error || '下载失败', 502)
  const existing = await findDownload(task.bvid)
  return existing ?? { bvid: task.bvid, title: task.title, bytes: task.received, at: Date.now() }
}

async function downloadAudio(state, bvid, cid, title, task = null) {
  await ensureMediaDirs()
  const existing = await findDownload(bvid)
  if (existing !== null) {
    if (task !== null) {
      task.received = existing.bytes
      task.total = existing.bytes
    }
    return existing
  }
  const final = downloadPathFor(title, bvid)
  const temp = join(DOWNLOAD_DIR, `.${bvid}.${process.pid}.${randomUUID().slice(0, 6)}.part`)
  try {
    const cached = await cacheInfo(bvid)
    if (cached !== null) {
      if (task !== null) {
        task.total = cached.bytes
        task.received = 0
      }
      await copyFile(cached.file, temp)
      if (task !== null) task.received = cached.bytes
    } else {
      const audioUrl = await resolveAudioUrl(state, bvid, cid)
      const upstream = await fetch(audioUrl, { headers: baseHeaders(null), redirect: 'follow' })
      if (!upstream.ok) {
        throw new ApiError(`音频 CDN 返回 ${upstream.status}`, 502)
      }
      if (upstream.body === null) throw new ApiError('音频 CDN 没有返回内容', 502)
      const length = Number(upstream.headers.get('content-length'))
      if (task !== null) {
        task.total = Number.isFinite(length) && length > 0 ? length : 0
        task.received = 0
      }
      let received = 0
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length
          if (task !== null) task.received = received
          callback(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(upstream.body), meter, createWriteStream(temp))
      if (task !== null) task.received = received
    }
    await rename(temp, final).catch(async (error) => {
      // Windows 不允许 rename 覆盖已有文件；只有同名下载时才走到这里。
      if (error?.code === 'EEXIST' || error?.code === 'EPERM') {
        await rm(final, { force: true })
        await rename(temp, final)
        return
      }
      throw error
    })
    const info = await stat(final)
    return { bvid, title: safeTitle(title, bvid), file: final, bytes: info.size, at: Math.round(info.mtimeMs) }
  } finally {
    await unlink(temp).catch(() => {})
  }
}

async function streamAudioCached(state, req, res, url, bvid) {
  const controller = new AbortController()
  let headersReceived = false
  // Node 的 fetch 在响应体还在读时被 abort 会在内部抛出不可捕获的 AbortError。
  // 所以只在还没拿到响应头、请求仍挂起时允许取消；拿到响应后改为销毁数据流。
  const abortIfPending = () => {
    if (headersReceived) return
    try { controller.abort() } catch { /* 已经结束的请求忽略即可 */ }
  }
  res.on('close', abortIfPending)
  let upstream
  try {
    upstream = await fetch(url, { headers: baseHeaders(null), redirect: 'follow', signal: controller.signal })
  } catch (error) {
    if (error.name === 'AbortError') return
    sendJson(res, 502, { error: `音频 CDN 连接失败：${error.message}` })
    return
  } finally {
    headersReceived = true
    res.off('close', abortIfPending)
  }
  if (!upstream.ok && upstream.status !== 206) {
    const text = await upstream.text().catch(() => '')
    sendJson(res, 502, { error: `音频 CDN 返回 ${upstream.status}${text === '' ? '' : `：${text.slice(0, 120)}`}` })
    return
  }
  if (upstream.body === null) {
    res.statusCode = 502
    res.end()
    return
  }
  res.statusCode = 200
  const contentType = String(upstream.headers.get('content-type') ?? '')
  res.setHeader('content-type', contentType === '' || contentType.startsWith('application/octet-stream') || contentType.startsWith('video/mp4') ? 'audio/mp4' : contentType)
  const length = upstream.headers.get('content-length')
  if (length !== null) res.setHeader('content-length', length)
  res.setHeader('accept-ranges', 'bytes')

  const temp = join(CACHE_DIR, `${bvid}.${process.pid}.${randomUUID().slice(0, 6)}.part`)
  const target = join(CACHE_DIR, `${bvid}.m4a`)
  const cache = createWriteStream(temp)
  const pass = new PassThrough()
  const source = Readable.fromWeb(upstream.body)
  let finished = false
  let cleaned = false
  const cleanup = () => {
    if (finished || cleaned) return
    cleaned = true
    source.destroy()
    cache.destroy()
    pass.destroy()
    unlink(temp).catch(() => {})
    if (!res.writableEnded) res.destroy()
  }
  pass.on('data', (chunk) => {
    if (!cleaned) cache.write(chunk)
  })
  pass.on('end', () => {
    finished = true
    cache.end()
  })
  pass.on('error', cleanup)
  cache.on('error', cleanup)
  cache.on('finish', async () => {
    if (!finished) return cleanup()
    try {
      await rename(temp, target).catch(async (error) => {
        if (error?.code === 'EEXIST' || error?.code === 'EPERM') {
          await rm(target, { force: true })
          await rename(temp, target)
          return
        }
        throw error
      })
    } catch {
      await unlink(temp).catch(() => {})
    }
  })
  res.on('close', () => {
    if (!res.writableEnded) cleanup()
  })
  source.on('error', cleanup)
  source.pipe(pass)
  pass.pipe(res)
}

async function streamAudio(state, req, res, url) {
  const range = req.headers.range
  const controller = new AbortController()
  let headersReceived = false
  const abortIfPending = () => {
    if (headersReceived) return
    try { controller.abort() } catch { /* 已经结束的请求忽略即可 */ }
  }
  res.on('close', abortIfPending)
  const headers = baseHeaders(null, range === undefined ? {} : { range })
  let upstream
  try {
    upstream = await fetch(url, { headers, redirect: 'follow', signal: controller.signal })
  } catch (error) {
    if (error.name === 'AbortError') return
    sendJson(res, 502, { error: `音频 CDN 连接失败：${error.message}` })
    return
  } finally {
    headersReceived = true
    res.off('close', abortIfPending)
  }
  if (!upstream.ok && upstream.status !== 206) {
    const text = await upstream.text().catch(() => '')
    sendJson(res, 502, { error: `音频 CDN 返回 ${upstream.status}${text === '' ? '' : `：${text.slice(0, 120)}`}` })
    return
  }
  res.statusCode = upstream.status
  for (const [header, value] of upstream.headers) {
    if (['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'last-modified', 'etag'].includes(header)) {
      res.setHeader(header, value)
    }
  }
  const contentType = String(res.getHeader('content-type') ?? '')
  if (contentType === '' || contentType.startsWith('application/octet-stream') || contentType.startsWith('video/mp4')) {
    res.setHeader('content-type', 'audio/mp4')
  }
  if (upstream.body === null) {
    res.end()
    return
  }
  const body = Readable.fromWeb(upstream.body)
  body.on('error', () => { res.destroy() })
  res.on('close', () => { body.destroy() })
  body.pipe(res)
}

async function qrCode(url) {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true })
}

function parseLoginCookies(loginUrl) {
  const cookies = {}
  if (typeof loginUrl !== 'string' || loginUrl === '') return cookies
  let raw = ''
  try {
    raw = new URL(loginUrl).search.replace(/^\?/, '')
  } catch {
    return cookies
  }
  for (const part of raw.split('&')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    cookies[decodeURIComponent(part.slice(0, index))] = part.slice(index + 1)
  }
  return cookies
}

function cookiePairsFromHeaders(response) {
  const cookies = {}
  let lines = []
  if (typeof response.headers.getSetCookie === 'function') {
    lines = response.headers.getSetCookie()
  } else {
    const combined = response.headers.get('set-cookie') ?? ''
    lines = combined === '' ? [] : combined.split(/,(?=\s*[^;=]+=)/)
  }
  for (const line of lines) {
    const pair = line.split(';', 1)[0]
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    if (name !== '') cookies[name] = pair.slice(index + 1).trim()
  }
  return cookies
}

async function readBody(req) {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > 64 * 1024) throw new ApiError('请求体过大', 413)
  }
  return text
}

async function readJsonBody(req) {
  const text = await readBody(req)
  if (text.trim() === '') return {}
  try {
    const body = JSON.parse(text)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object')
    return body
  } catch {
    throw new ApiError('请求格式不正确', 400)
  }
}

// 仅用于排查“拖动进度条后从头重播”这类媒体时序问题：客户端把关键事件
// 追加到本机 ~/.dsh-bili-music/trace.log，不包含任何凭据。
async function handleTrace(req, res) {
  if (req.method === 'GET') {
    let text = ''
    try {
      text = await readFile(TRACE_FILE, 'utf8')
    } catch {
      text = ''
    }
    sendJson(res, 200, { lines: text.split('\n').filter((line) => line !== '').slice(-250) })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  const body = await readJsonBody(req)
  await mkdir(DATA_DIR, { recursive: true })
  await appendFile(TRACE_FILE, `${JSON.stringify({ at: new Date().toISOString(), ...body })}\n`, 'utf8')
  sendJson(res, 200, { ok: true })
}

let browserLoginTask = null
let browserLoginError = ''

async function startBrowserLogin(ctx, state) {
  if (browserLoginTask !== null) return { started: true, running: true }
  browserLoginError = ''
  const task = (async () => {
    const profile = process.env.DSH_PROFILE || 'desktop'
    const profileRequire = createRequire(join(homedir(), '.dsh', 'profiles', profile, 'package.json'))
    const { chromium } = profileRequire('playwright-core')
    const browser = await chromium.launch({
      channel: 'msedge',
      headless: false,
      args: ['--start-maximized'],
    })
    try {
      const context = await browser.newContext({ viewport: null })
      const page = await context.newPage()
      await page.goto(`${PASSPORT}/login`, { waitUntil: 'domcontentloaded', timeout: 45000 })
      const deadline = Date.now() + 5 * 60 * 1000
      const names = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']
      while (Date.now() < deadline) {
        if (page.isClosed()) break
        const cookies = await context.cookies()
        const found = {}
        for (const cookie of cookies) {
          if (names.includes(cookie.name) && cookie.domain.includes('bilibili.com')) found[cookie.name] = cookie.value
        }
        if (found.SESSDATA !== undefined) {
          await saveSession(ctx, state, found)
          return
        }
        await sleep(1000)
      }
    } finally {
      await browser.close().catch(() => {})
    }
  })().catch((error) => {
    browserLoginError = error instanceof Error ? error.message : String(error)
  }).finally(() => {
    browserLoginTask = null
  })
  browserLoginTask = task
  return { started: true, running: true }
}

async function handleApi(ctx, state, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.slice(PREFIX.length) || '/'
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1)

  try {
    if (path === '/trace') {
      await handleTrace(req, res)
      return
    }

    if (req.method === 'GET' && path === '/me') {
      const me = await getMe(state)
      const expiresAt = sessionExpiry(state.session)
      sendJson(res, 200, {
        loggedIn: me !== null,
        user: me === null ? null : { ...me, expiresAt },
        expiresAt,
      })
      return
    }

    if (req.method === 'GET' && path === '/qr') {
      const body = await fetchJson(`${PASSPORT}/x/passport-login/web/qrcode/generate?source=main-fe-header`)
      if (body.code !== 0) throw new ApiError(body.message || '无法生成登录二维码', 502)
      const loginUrl = body.data?.url
      const key = body.data?.qrcode_key
      if (typeof loginUrl !== 'string' || typeof key !== 'string') throw new ApiError('二维码数据不完整', 502)
      sendJson(res, 200, { key, url: loginUrl, svg: await qrCode(loginUrl) })
      return
    }

    if (req.method === 'GET' && path === '/qr/poll') {
      const key = url.searchParams.get('key') ?? ''
      if (key === '') throw new ApiError('缺少 qrcode_key', 400)
      const { body, response } = await fetchJsonRaw(`${PASSPORT}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}&source=main-fe-header`)
      const code = body?.data?.code
      if (code === 0) {
        const cookies = {
          ...cookiePairsFromHeaders(response),
          ...parseLoginCookies(body.data?.url),
        }
        if (cookies.SESSDATA === undefined) {
          const keys = Object.keys(cookies).join(',') || '无'
          throw new ApiError(`登录成功但未拿到 SESSDATA（拿到：${keys}）`, 502)
        }
        await saveSession(ctx, state, cookies)
        const me = await getMe(state, { force: true })
        sendJson(res, 200, { status: 'ok', user: me })
        return
      }
      if (code === 86101) { sendJson(res, 200, { status: 'waiting' }); return }
      if (code === 86090) { sendJson(res, 200, { status: 'scanned' }); return }
      if (code === 86038) { sendJson(res, 200, { status: 'expired' }); return }
      sendJson(res, 200, { status: 'unknown', message: body?.data?.message ?? body.message ?? '' })
      return
    }

    if (req.method === 'POST' && path === '/login/browser') {
      await readBody(req)
      const result = await startBrowserLogin(ctx, state)
      sendJson(res, 200, { ...result, error: browserLoginError })
      return
    }

    if (req.method === 'POST' && path === '/logout') {
      await readBody(req)
      await clearSession(ctx, state)
      sendJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'GET' && path === '/library') {
      const library = await ensureLibrary(state)
      sendJson(res, 200, { favorites: library.favorites, playlists: library.playlists })
      return
    }

    if (req.method === 'POST' && path === '/library/favorites/batch') {
      const body = await readJsonBody(req)
      const incoming = Array.isArray(body.tracks) ? body.tracks : []
      if (incoming.length === 0) throw new ApiError('没有选中歌曲', 400)
      if (incoming.length > 200) throw new ApiError('一次最多处理 200 首', 400)
      const byBvid = new Map()
      for (const item of incoming) {
        const track = normalizeTrack(item)
        if (track !== null) byBvid.set(track.bvid, track)
      }
      const tracks = [...byBvid.values()]
      if (tracks.length === 0) throw new ApiError('选中歌曲不合法', 400)
      const favorite = body.favorite !== false
      const library = await ensureLibrary(state)
      if (favorite) {
        for (const track of tracks) {
          const index = library.favorites.findIndex((item) => item.bvid === track.bvid)
          if (index >= 0) library.favorites[index] = track
          else library.favorites.unshift(track)
        }
      } else {
        const ids = new Set(tracks.map((track) => track.bvid))
        library.favorites = library.favorites.filter((item) => !ids.has(item.bvid))
      }
      await saveLibrary(state)
      sendJson(res, 200, { ok: true, favorite, count: tracks.length, favorites: library.favorites })
      return
    }

    if (req.method === 'POST' && path === '/library/favorite') {
      const body = await readJsonBody(req)
      const track = normalizeTrack(body.track)
      const favorite = body.favorite !== false
      const library = await ensureLibrary(state)
      const index = library.favorites.findIndex((item) => item.bvid === track.bvid)
      if (favorite) {
        if (index >= 0) library.favorites[index] = track
        else library.favorites.unshift(track)
      } else if (index >= 0) {
        library.favorites.splice(index, 1)
      }
      await saveLibrary(state)
      sendJson(res, 200, { ok: true, favorite, count: library.favorites.length })
      return
    }

    if (req.method === 'POST' && path === '/library/playlists') {
      const body = await readJsonBody(req)
      const library = await ensureLibrary(state)
      if (library.playlists.length >= 50) throw new ApiError('最多只能建 50 个歌单', 400)
      const playlist = { id: randomUUID(), name: cleanPlaylistName(body.name), tracks: [], createdAt: Date.now() }
      library.playlists.unshift(playlist)
      await saveLibrary(state)
      sendJson(res, 200, { ok: true, playlist })
      return
    }

    if (req.method === 'POST' && path === '/library/playlists/rename') {
      const body = await readJsonBody(req)
      const library = await ensureLibrary(state)
      const playlist = playlistById(library, body.id)
      playlist.name = cleanPlaylistName(body.name)
      await saveLibrary(state)
      sendJson(res, 200, { ok: true, playlist })
      return
    }

    if (req.method === 'POST' && path === '/library/playlists/delete') {
      const body = await readJsonBody(req)
      const library = await ensureLibrary(state)
      const playlist = playlistById(library, body.id)
      library.playlists = library.playlists.filter((item) => item.id !== playlist.id)
      await saveLibrary(state)
      sendJson(res, 200, { ok: true, id: playlist.id })
      return
    }

    if (req.method === 'POST' && path === '/library/playlists/add') {
      const body = await readJsonBody(req)
      const library = await ensureLibrary(state)
      const playlist = playlistById(library, body.id)
      const incoming = Array.isArray(body.tracks) ? body.tracks : [body.track]
      if (incoming.length > 500) throw new ApiError('一次最多加入 500 首', 400)
      const tracks = incoming
        .map((item) => normalizeTrack(item))
        .filter((track) => track !== null)
      if (tracks.length === 0) throw new ApiError('没有可加入的歌曲', 400)
      let changed = false
      for (const track of tracks) {
        if (!playlist.tracks.some((item) => item.bvid === track.bvid)) {
          if (playlist.tracks.length >= 500) throw new ApiError('一个歌单最多 500 首', 400)
          playlist.tracks.push(track)
          changed = true
        }
      }
      if (changed) await saveLibrary(state)
      sendJson(res, 200, { ok: true, playlist })
      return
    }

    if (req.method === 'POST' && path === '/library/playlists/remove') {
      const body = await readJsonBody(req)
      const library = await ensureLibrary(state)
      const playlist = playlistById(library, body.id)
      const incoming = Array.isArray(body.bvids) ? body.bvids : [body.bvid]
      const ids = new Set(incoming.map((value) => cleanText(value, 24)).filter((value) => value !== ''))
      playlist.tracks = playlist.tracks.filter((item) => !ids.has(item.bvid))
      await saveLibrary(state)
      sendJson(res, 200, { ok: true, playlist })
      return
    }

    if (req.method === 'POST' && path === '/library/playlists/reorder') {
      const body = await readJsonBody(req)
      const library = await ensureLibrary(state)
      const playlist = playlistById(library, body.id)
      const from = Number(body.from)
      const to = Number(body.to)
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= playlist.tracks.length || to >= playlist.tracks.length) {
        throw new ApiError('排序位置不合法', 400)
      }
      if (from !== to) {
        const [item] = playlist.tracks.splice(from, 1)
        playlist.tracks.splice(to, 0, item)
        await saveLibrary(state)
      }
      sendJson(res, 200, { ok: true, playlist })
      return
    }

    if (req.method === 'GET' && path === '/lyrics') {
      const bvid = cleanText(url.searchParams.get('bvid'), 24)
      if (!/^BV[0-9A-Za-z]{8,}$/.test(bvid)) throw new ApiError('歌曲 bvid 不合法', 400)
      const cidValue = Number(url.searchParams.get('cid'))
      const cid = Number.isFinite(cidValue) && cidValue > 0 ? cidValue : 0
      sendJson(res, 200, await videoLyrics(state, bvid, cid))
      return
    }

    if (req.method === 'GET' && path === '/following') {
      const result = await following(state, page, 30)
      sendJson(res, 200, { items: result.items, more: page * 30 < result.total })
      return
    }

    if (req.method === 'GET' && path === '/up') {
      const mid = Number(url.searchParams.get('mid'))
      if (!Number.isFinite(mid) || mid <= 0) throw new ApiError('缺少 UP 主 mid', 400)
      const requested = Number(url.searchParams.get('ps'))
      const pageSize = Number.isFinite(requested) && requested > 0 ? Math.min(50, Math.floor(requested)) : 30
      const result = await upVideos(state, mid, page, pageSize)
      sendJson(res, 200, { items: result.items, more: page * pageSize < result.total, total: result.total })
      return
    }

    if (req.method === 'GET' && path === '/favorites') {
      sendJson(res, 200, await favoriteFolders(state))
      return
    }

    if (req.method === 'GET' && path === '/favorite') {
      const id = Number(url.searchParams.get('id'))
      if (!Number.isFinite(id) || id <= 0) throw new ApiError('缺少收藏夹 id', 400)
      const requested = Number(url.searchParams.get('ps'))
      const pageSize = Number.isFinite(requested) && requested > 0 ? Math.min(40, Math.floor(requested)) : 20
      sendJson(res, 200, await favoriteItems(state, id, page, pageSize))
      return
    }

    if (req.method === 'GET' && path === '/search') {
      const keyword = (url.searchParams.get('keyword') ?? '').trim()
      if (keyword === '') throw new ApiError('请输入要搜索的关键词', 400)
      const result = await searchVideos(state, keyword, page)
      sendJson(res, 200, { items: result.items, more: result.more, total: result.total, page })
      return
    }

    if (req.method === 'GET' && path === '/popular') {
      const result = await popularVideos(state, page)
      sendJson(res, 200, { items: result.items, more: result.more, total: result.total, page })
      return
    }

    if (req.method === 'GET' && path === '/media') {
      sendJson(res, 200, await mediaStatus())
      return
    }

    if (req.method === 'POST' && path === '/download') {
      await state.tasksReady
      const body = await readJsonBody(req)
      const bvid = cleanText(body.bvid, 24)
      if (!/^BV[0-9A-Za-z]{8,}$/.test(bvid)) throw new ApiError('歌曲 bvid 不合法', 400)
      const title = String(body.title ?? '').slice(0, 120)
      const cidValue = Number(body.cid)
      const cid = Number.isFinite(cidValue) && cidValue > 0 ? cidValue : await resolveCid(state, bvid)
      const task = enqueueDownload(state, { bvid, cid, title, author: body.author })
      const item = await waitForDownloadTask(state, task)
      sendJson(res, 200, { ok: true, item })
      return
    }

    if (req.method === 'POST' && path === '/download/task') {
      await state.tasksReady
      const body = await readJsonBody(req)
      const bvid = cleanText(body.bvid, 24)
      if (!/^BV[0-9A-Za-z]{8,}$/.test(bvid)) throw new ApiError('歌曲 bvid 不合法', 400)
      const title = String(body.title ?? '').slice(0, 120)
      const cidValue = Number(body.cid)
      const cid = Number.isFinite(cidValue) && cidValue > 0 ? cidValue : await resolveCid(state, bvid)
      const task = enqueueDownload(state, { bvid, cid, title, author: body.author })
      sendJson(res, 202, { ok: true, task: serializeDownloadTask(task) })
      return
    }

    if (req.method === 'GET' && path === '/download/tasks') {
      await state.tasksReady
      pruneDownloadTasks(state)
      const tasks = [...state.downloadTasks.values()]
        .sort((left, right) => right.startedAt - left.startedAt)
        .map(serializeDownloadTask)
      sendJson(res, 200, { tasks })
      return
    }

    if (req.method === 'POST' && path === '/media/open') {
      await readBody(req)
      await ensureMediaDirs()
      openMediaFolder()
      sendJson(res, 200, { ok: true, path: DOWNLOAD_DIR })
      return
    }

    if (req.method === 'POST' && path === '/cache/clear') {
      await readBody(req)
      sendJson(res, 200, { ok: true, ...(await clearCacheFiles()) })
      return
    }

    throw new ApiError('未知接口', 404)
  } catch (error) {
    if (res.headersSent) {
      res.destroy()
      return
    }
    const status = error instanceof ApiError ? error.status : 500
    sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
  }
}

async function handleStream(state, req, res) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const bvid = url.searchParams.get('bvid') ?? ''
    if (!/^BV[0-9A-Za-z]{8,}$/.test(bvid)) throw new ApiError('缺少有效的 bvid', 400)
    // 本地文件优先：下载/缓存命中时不应该再为了拿 cid 去请求 B 站。
    // 否则离线、B 站接口慢或被限流时，已经下载好的歌仍会卡在“缓冲中”。
    const downloaded = await findDownload(bvid)
    if (downloaded !== null) {
      await serveLocalFile(req, res, downloaded.file)
      return
    }
    const cached = await cacheInfo(bvid)
    if (cached !== null) {
      await serveLocalFile(req, res, cached.file)
      return
    }
    const cidParam = Number(url.searchParams.get('cid'))
    const cid = Number.isFinite(cidParam) && cidParam > 0 ? cidParam : await resolveCid(state, bvid)
    const audioUrl = await resolveAudioUrl(state, bvid, cid)
    if (req.method === 'GET' && req.headers.range === undefined) {
      await streamAudioCached(state, req, res, audioUrl, bvid)
    } else {
      await streamAudio(state, req, res, audioUrl)
    }
  } catch (error) {
    if (res.headersSent) {
      res.destroy()
      return
    }
    const status = error instanceof ApiError ? error.status : 500
    sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
  }
}

export function apply(ctx) {
  const state = createState(ctx)
  state.restored = loadSession(ctx, state).then((session) => {
    state.session = session
    return session
  }).catch(() => null)

  state.tasksReady = loadDownloadTasks(state).catch(() => {})

  ctx.effect(() => () => {
    if (state.tasksSaveTimer !== undefined) {
      clearTimeout(state.tasksSaveTimer)
      state.tasksSaveTimer = undefined
    }
    saveDownloadTasks(state).catch(() => {})
  }, 'bili-music: persist download tasks')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      await state.restored
      await handleApi(ctx, state, req, res)
    },
  }), 'bili-music: api routes')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STREAM,
    handler: async (req, res) => {
      await state.restored
      await handleStream(state, req, res)
    },
  }), 'bili-music: audio stream')

  ctx.effect(() => {
    let alive = true
    const run = () => {
      if (alive) cleanupCache().catch(() => {})
    }
    ensureMediaDirs().then(run).catch(() => {})
    const timer = setInterval(run, CACHE_CLEAN_INTERVAL)
    timer.unref?.()
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, 'bili-music: media cache')
}
