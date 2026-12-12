/**
 * Client half of the Bilibili music sidebar.
 *
 * A right-Sidebar tab type plus its body. Everything network-facing lives in
 * the Host plugin; this file only renders and drives one <audio> element.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-bili-music',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const ID = '@local/dsh-bili-music'
    const KIND = 'bili-music'
    const API = '/bili-music/api'
    const CLIENT_VERSION = '1.2.1'
    // In the desktop shell the page is a custom-protocol origin. Its forwarding
    // layer drops Content-Length, so a media element cannot seek: setting
    // currentTime snaps back to 0. Fetching the same track through the page's
    // normal fetch path and turning it into a Blob URL gives Chromium a local,
    // seekable resource instead.
    const DESKTOP_BLOB = location.protocol === 'dsh-app:' || typeof globalThis.__DSH_TRANSPORT__?.streamBaseUrl === 'string'
    let blobUrl = ''
    let blobAbort = null

    function streamUrl(track) {
      return `${API}/stream?bvid=${encodeURIComponent(track.bvid)}`
    }

    // Versions before 1.0.1 created a detached `new Audio()` with no id, so a
    // hot-reloaded client cannot find and stop it. If we are being evaluated
    // on a page that still has the old UI but has never recorded a client
    // version, reload once: that guarantees the orphaned audio is gone. From
    // 1.0.1 on, the audio has a stable id and is taken over instead.
    function migratePreviousClient() {
      try {
        const previous = window.__dshBiliMusicVersion
        window.__dshBiliMusicVersion = CLIENT_VERSION
        if (previous !== undefined && previous !== CLIENT_VERSION) {
          // 热更新/重新加载到新版本时，让旧页面彻底换一份代码，避免旧组件
          // 和旧事件处理器继续留着。
          window.location.reload()
          return
        }
        if (previous === undefined && (document.querySelector('.bm-root') || document.querySelector('.bm-top-player'))) {
          window.location.reload()
        }
      } catch {
        // A reload is only a migration aid; never block the plugin on it.
      }
    }
    migratePreviousClient()

    // ---------------------------------------------------------------- helpers

    function request(path, options = {}) {
      const init = {
        method: options.method ?? 'GET',
        credentials: 'same-origin',
      }
      if (options.body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(options.body)
      }
      return fetch(API + path, init).then(async (response) => {
        const text = await response.text()
        let data
        try {
          data = text === '' ? {} : JSON.parse(text)
        } catch {
          throw new Error(`音乐服务返回了异常内容（HTTP ${response.status}）`)
        }
        if (!response.ok) throw new Error(data?.error ?? `请求失败（HTTP ${response.status}）`)
        return data
      })
    }

    function image(url) {
      if (typeof url !== 'string' || url === '') return ''
      if (url.startsWith('//')) return `https:${url}`
      if (url.startsWith('http://')) return `https://${url.slice(7)}`
      return url
    }

    function expiryText(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return ''
      try {
        return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
      } catch {
        return ''
      }
    }

    function durationText(value) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        const total = Math.max(0, Math.round(value))
        const m = Math.floor(total / 60)
        const s = total % 60
        return `${m}:${String(s).padStart(2, '0')}`
      }
      return typeof value === 'string' ? value : ''
    }

    function sizeText(bytes) {
      const value = Math.max(0, Number(bytes) || 0)
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`
      if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
      return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`
    }

    function fromVideo(video, fallbackAuthor) {
      return {
        bvid: video.bvid,
        title: video.title,
        author: video.author || fallbackAuthor || '',
        mid: video.mid ?? 0,
        face: image(video.face ?? ''),
        cover: image(video.cover),
        duration: durationText(video.duration),
      }
    }

    function playableVideo(video) {
      return video !== null && typeof video.bvid === 'string' && video.bvid !== '' && video.title !== '已失效视频'
    }

    function coverOf(track) {
      return track?.cover || ''
    }

    // ----------------------------------------------------------------- player

    const VOLUME_KEY = 'dsh-bili-music.volume'
    const MODE_KEY = 'dsh-bili-music.mode'
    const MODE_LABELS = { list: '列表循环', one: '单曲循环', shuffle: '随机播放' }
    const AUDIO_ID = 'dsh-bili-music-audio'

    // One <audio> element per page, owned by this plugin. Keeping it in the
    // document (instead of a detached `new Audio()`) means a hot-reloaded
    // client can find the previous element and stop it before starting a new
    // one; otherwise both elements keep playing and the tracks overlap.
    function retireAudioElement(audio) {
      if (!audio) return
      try {
        audio.pause()
        audio.removeAttribute('src')
        try { audio.load() } catch { /* element may already be gone */ }
        audio.muted = true
        audio.play = () => Promise.resolve()
        audio.remove()
      } catch {
        // Best effort: never let cleanup break the new player.
      }
    }

    function takeOverAudioElement() {
      if (typeof document === 'undefined') return
      const previous = document.getElementById(AUDIO_ID)
      if (previous) retireAudioElement(previous)
    }

    function readVolume() {
      try {
        const value = Number(localStorage.getItem(VOLUME_KEY))
        return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0.8
      } catch {
        return 0.8
      }
    }

    function readMode() {
      try {
        const value = localStorage.getItem(MODE_KEY)
        return value === 'one' || value === 'shuffle' || value === 'list' ? value : 'list'
      } catch {
        return 'list'
      }
    }

    const player = {
      audio: null,
      queue: [],
      index: -1,
      volume: readVolume(),
      mode: readMode(),
      time: 0,
      duration: 0,
      playing: false,
      buffering: false,
      seeking: false,
      seekToken: 0,
      seekTarget: null,
      seekAt: 0,
      lastSeekTarget: null,
      lastSeekAt: 0,
      seekRetries: 0,
      pendingSeek: null,
      pendingSeekRatio: null,
      seekNearEndAt: 0,
      error: '',
      failures: 0,
      traces: 0,
      listeners: new Set(),
      snapshot: null,

      // 诊断用：把“拖动后重播”相关的媒体时序写到 Host 的 trace.log。
      // 只记录播放器状态和调用栈，不含任何登录凭据。
      trace(event, data = {}) {
        if (this.traces >= 240) return
        this.traces += 1
        let stack = ''
        try {
          stack = String(new Error().stack || '').split('\n').slice(2, 6).join(' | ').slice(0, 700)
        } catch { /* ignore */ }
        const audio = this.audio
        const payload = {
          event,
          stack,
          mode: this.mode,
          index: this.index,
          queueLength: this.queue.length,
          pTime: this.time,
          pDuration: this.duration,
          seeking: this.seeking,
          seekTarget: this.seekTarget,
          lastSeekTarget: this.lastSeekTarget,
          lastSeekAt: this.lastSeekAt,
          seekNearEndAt: this.seekNearEndAt,
          audio: audio === null ? null : {
            time: audio.currentTime,
            duration: audio.duration,
            readyState: audio.readyState,
            networkState: audio.networkState,
            paused: audio.paused,
            ended: audio.ended,
            src: audio.currentSrc || audio.src,
          },
          ...data,
        }
        try {
          fetch(`${API}/trace`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            keepalive: true,
          }).catch(() => {})
        } catch { /* diagnostics must never break playback */ }
      },

      emit() {
        this.snapshot = {
          queue: this.queue,
          index: this.index,
          volume: this.volume,
          mode: this.mode,
          time: this.time,
          duration: this.duration,
          playing: this.playing,
          buffering: this.buffering,
          error: this.error,
        }
        for (const listener of this.listeners) listener()
      },

      subscribe(listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },

      ensure() {
        if (this.audio !== null) return this.audio
        takeOverAudioElement()
        const audio = document.createElement('audio')
        audio.id = AUDIO_ID
        audio.preload = 'auto'
        audio.setAttribute('playsinline', '')
        audio.setAttribute('aria-hidden', 'true')
        audio.style.display = 'none'
        document.body.appendChild(audio)
        audio.volume = this.volume
        audio.addEventListener('timeupdate', () => {
          if (this.seeking) return
          const now = Date.now()
          const time = audio.currentTime || 0
          if (!this.seeking && this.time > 5 && time < 1) {
            this.trace('timeupdate-reset', { previousTime: this.time, time })
          }
          // 有些媒体栈在 seek 完成后还会补发一条 currentTime=0 的旧事件。
          // 播放中且刚 seek 过时，把这种“假归零”拉回目标位置，而不是让
          // 进度条真的回到 0。
          if (!audio.paused && this.lastSeekTarget !== null && this.lastSeekTarget > 3
            && now - this.lastSeekAt < 5000 && time < 1) {
            this.trace('stale-zero-timeupdate', { time, lastSeekTarget: this.lastSeekTarget })
            this.time = this.lastSeekTarget
            this.emit()
            try { audio.currentTime = this.lastSeekTarget } catch { /* not fatal */ }
            return
          }
          if (this.seekTarget !== null) {
            const recent = now - this.seekAt < 2500
            // 有些浏览器 seek 后会先抛一次 0/旧位置的 timeupdate。
            // 在目标位置稳定之前忽略这种向后跳，必要时再补一次 seek。
            if (recent && time < this.seekTarget - 1.5) {
              this.time = this.seekTarget
              this.emit()
              if (this.seekRetries < 2) {
                this.seekRetries += 1
                try { audio.currentTime = this.seekTarget } catch { /* not fatal */ }
              }
              return
            }
            if (!recent || Math.abs(time - this.seekTarget) < 1) this.seekTarget = null
          }
          this.time = time
          this.emit()
        })
        audio.addEventListener('durationchange', () => {
          this.duration = Number.isFinite(audio.duration) ? audio.duration : 0
          if (audio.duration === 0 || Date.now() - this.lastSeekAt < 10000) {
            this.trace('durationchange', { audioDuration: audio.duration, pendingSeek: this.pendingSeek, pendingSeekRatio: this.pendingSeekRatio })
          }
          this.emit()
          // 用户在音频还没拿到时长时拖了进度条：先记住目标，等时长到了
          // 再真正 seek，避免看起来“拖完又跳回 0”。
          if (this.pendingSeek !== null && audio.duration > 0) {
            const target = this.pendingSeek
            this.pendingSeek = null
            this.seek(target)
          } else if (this.pendingSeekRatio !== null && audio.duration > 0) {
            const ratio = this.pendingSeekRatio
            this.pendingSeekRatio = null
            this.seek(audio.duration * ratio)
          }
        })
        audio.addEventListener('playing', () => {
          this.playing = true
          this.buffering = false
          this.error = ''
          this.failures = 0
          this.emit()
        })
        audio.addEventListener('waiting', () => {
          this.buffering = true
          if (this.time < 2 || Date.now() - this.lastSeekAt < 10000) this.trace('waiting')
          this.emit()
        })
        audio.addEventListener('stalled', () => {
          this.buffering = true
          this.emit()
        })
        audio.addEventListener('seeking', () => {
          this.trace('event-seeking', { audioTime: audio.currentTime })
        })
        audio.addEventListener('seeked', () => {
          this.trace('event-seeked', { audioTime: audio.currentTime })
        })
        audio.addEventListener('canplay', () => {
          if (this.buffering) {
            this.buffering = false
            this.emit()
          }
        })
        audio.addEventListener('pause', () => {
          this.playing = false
          this.buffering = false
          this.emit()
        })
        audio.addEventListener('ended', () => {
          this.trace('ended', { sinceSeekMs: this.lastSeekAt === 0 ? null : Date.now() - this.lastSeekAt })
          this.playing = false
          this.buffering = false
          // seek 刚完成时浏览器/媒体栈可能立刻补一个 ended（尤其目标落点
          // 贴近真实末尾，或 duration 元数据和真实时长有偏差）。这时绝不
          // 自动切歌/循环，否则会重新加载音频、从头出声，看起来就是“拖完
          // 归零并缓冲”。先停在末尾，等用户自己按下一首。
          if (this.seeking || (this.lastSeekAt !== 0 && Date.now() - this.lastSeekAt < 1500)) {
            this.seeking = false
            this.time = Number.isFinite(audio.duration) ? audio.duration : this.time
            this.emit()
            return
          }
          if (this.seekNearEndAt !== 0 && Date.now() - this.seekNearEndAt < 6000) {
            this.seekNearEndAt = 0
            this.time = Number.isFinite(audio.duration) ? audio.duration : this.time
            this.emit()
            return
          }
          this.next(true)
        })
        audio.addEventListener('error', () => {
          this.trace('audio-error', { code: audio.error?.code ?? null, message: audio.error?.message ?? '' })
          this.playing = false
          this.buffering = false
          this.error = audio.error?.code === 4 ? '这个视频没有可播放的音频' : '音频加载失败，点播放重试'
          this.emit()
          if (this.queue.length > 1 && this.failures < this.queue.length - 1) {
            this.failures += 1
            setTimeout(() => {
              if (this.audio === audio && !this.playing) this.next()
            }, 600)
          }
        })
        this.audio = audio
        return audio
      },

      current() {
        return this.queue[this.index] ?? null
      },

      load(autoplay = true) {
        const track = this.current()
        const audio = this.ensure()
        if (track === null) {
          audio.pause()
          audio.removeAttribute('src')
          if (blobAbort !== null) {
            blobAbort.abort()
            blobAbort = null
          }
          if (blobUrl !== '') {
            URL.revokeObjectURL(blobUrl)
            blobUrl = ''
          }
          this.seekToken += 1
          this.seeking = false
          this.seekTarget = null
          this.seekRetries = 0
          this.lastSeekTarget = null
          this.lastSeekAt = 0
          this.pendingSeek = null
          this.pendingSeekRatio = null
          this.seekNearEndAt = 0
          this.time = 0
          this.duration = 0
          this.playing = false
          this.emit()
          return
        }
        this.trace('load', { bvid: track.bvid, autoplay })
        this.error = ''
        this.seekToken += 1
        this.seeking = false
        this.seekTarget = null
        this.seekRetries = 0
        this.pendingSeek = null
        this.pendingSeekRatio = null
        this.seekNearEndAt = 0
        this.lastSeekTarget = null
        this.lastSeekAt = 0
        this.time = 0
        this.duration = 0
        this.buffering = false
        this.wantPlay = autoplay
        audio.pause()
        // 立刻清掉上一首的音频。否则切换歌曲时，上一首的 play() Promise 可能
        // 晚于 pause() 才兑现，把旧音频重新拉起来；新歌还在 fetch 时就会听到
        // 上一首（看起来像“选中了 A，实际在放 B”）。清空 src 后旧播放彻底
        // 停止，新歌加载失败也只会静音并报错，不会错播。
        audio.removeAttribute('src')
        try { audio.load() } catch { /* not fatal */ }
        if (blobAbort !== null) {
          blobAbort.abort()
          blobAbort = null
        }
        if (blobUrl !== '') {
          URL.revokeObjectURL(blobUrl)
          blobUrl = ''
        }
        const token = (this.sourceToken = (this.sourceToken ?? 0) + 1)
        if (DESKTOP_BLOB) {
          this.loadBlob(track, autoplay, token)
        } else {
          audio.src = streamUrl(track)
          if (autoplay) {
            audio.play().catch((error) => {
              this.playing = false
              this.buffering = false
              this.error = error.name === 'NotAllowedError' ? '点一下播放按钮开始' : '这个视频暂时无法播放'
              this.emit()
            })
          }
        }
        this.emit()
        this.mediaSession(track)
      },

      loadBlob(track, autoplay, token) {
        const controller = new AbortController()
        blobAbort = controller
        this.buffering = true
        this.playing = false
        this.emit()
        fetch(streamUrl(track), { credentials: 'same-origin', signal: controller.signal })
          .then(async (response) => {
            if (!response.ok) throw new Error(`音频加载失败（HTTP ${response.status}）`)
            const type = response.headers.get('content-type') || 'audio/mp4'
            return { type, buffer: await response.arrayBuffer() }
          })
          .then(({ type, buffer }) => {
            if (token !== this.sourceToken || this.audio === null) return
            const next = URL.createObjectURL(new Blob([buffer], { type }))
            if (blobUrl !== '') URL.revokeObjectURL(blobUrl)
            blobUrl = next
            blobAbort = null
            const audio = this.ensure()
            audio.src = next
            this.buffering = false
            this.emit()
            if (this.wantPlay) {
              audio.play().catch((error) => {
                this.playing = false
                this.buffering = false
                this.error = error.name === 'NotAllowedError' ? '点一下播放按钮开始' : '这个视频暂时无法播放'
                this.emit()
              })
            }
          })
          .catch((error) => {
            if (error?.name === 'AbortError' || token !== this.sourceToken) return
            this.buffering = false
            this.playing = false
            this.error = error instanceof Error ? error.message : '这个视频暂时无法播放'
            if (this.audio !== null) {
              try {
                this.audio.pause()
                this.audio.removeAttribute('src')
                this.audio.load()
              } catch { /* not fatal */ }
            }
            this.emit()
          })
      },

      mediaSession(track) {
        try {
          if (typeof navigator === 'undefined' || navigator.mediaSession === undefined) return
          navigator.mediaSession.metadata = new MediaMetadata({
            title: track.title,
            artist: track.author || 'B站',
            album: 'B站音乐',
            artwork: track.cover === '' ? [] : [{ src: track.cover, sizes: '512x512', type: 'image/jpeg' }],
          })
          navigator.mediaSession.setActionHandler('play', () => { this.play() })
          navigator.mediaSession.setActionHandler('pause', () => { this.pause() })
          navigator.mediaSession.setActionHandler('previoustrack', () => { this.prev() })
          navigator.mediaSession.setActionHandler('nexttrack', () => { this.next() })
        } catch {
          // Media Session is a progressive enhancement.
        }
      },

      playList(tracks, start = 0) {
        if (tracks.length === 0) return
        this.queue = tracks.slice()
        this.index = Math.max(0, Math.min(start, tracks.length - 1))
        this.load()
      },

      add(tracks) {
        this.queue = this.queue.concat(tracks)
        this.emit()
      },

      play() {
        const audio = this.ensure()
        if (this.current() === null) return
        if (audio.src === '') {
          this.load()
          return
        }
        audio.play().catch((error) => {
          this.error = error.name === 'NotAllowedError' ? '点一下播放按钮开始' : '这个视频暂时无法播放'
          this.emit()
        })
      },

      pause() {
        this.ensure().pause()
      },

      toggle() {
        if (this.playing) this.pause()
        else this.play()
      },

      dispose() {
        const audio = this.audio
        this.audio = null
        if (blobAbort !== null) {
          blobAbort.abort()
          blobAbort = null
        }
        if (blobUrl !== '') {
          URL.revokeObjectURL(blobUrl)
          blobUrl = ''
        }
        retireAudioElement(audio)
        this.playing = false
        this.buffering = false
        this.time = 0
        this.duration = 0
      },

      randomIndex() {
        if (this.queue.length <= 1) return this.index
        let next = this.index
        while (next === this.index) next = Math.floor(Math.random() * this.queue.length)
        return next
      },

      next(auto = false) {
        this.trace('next-called', { auto })
        if (this.queue.length === 0) return
        if (auto && this.mode === 'one') {
          this.load()
          return
        }
        if (this.mode === 'shuffle') {
          this.index = this.randomIndex()
          this.load()
          return
        }
        this.index = (this.index + 1) % this.queue.length
        this.load()
      },

      prev() {
        this.trace('prev-called')
        if (this.ensure().currentTime > 3) {
          this.seek(0)
          return
        }
        if (this.queue.length === 0) return
        if (this.mode === 'one') {
          this.seek(0)
          return
        }
        if (this.mode === 'shuffle') {
          this.index = this.randomIndex()
          this.load()
          return
        }
        this.index = (this.index - 1 + this.queue.length) % this.queue.length
        this.load()
      },

      setMode(mode) {
        this.mode = mode === 'one' || mode === 'shuffle' ? mode : 'list'
        try {
          localStorage.setItem(MODE_KEY, this.mode)
        } catch {
          // Storage may be disabled; the mode still works for this page.
        }
        this.emit()
      },

      cycleMode() {
        const order = ['list', 'one', 'shuffle']
        const next = order[(order.indexOf(this.mode) + 1) % order.length]
        this.setMode(next)
        return next
      },

      seek(seconds) {
        const audio = this.ensure()
        if (!Number.isFinite(seconds)) return
        this.trace('seek-request', { seconds, audioTime: audio.currentTime, audioDuration: audio.duration })
        const nativeDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
        const knownDuration = nativeDuration || (Number.isFinite(this.duration) && this.duration > 0 ? this.duration : 0)
        if (knownDuration <= 0) {
          // 连歌曲时长都不知道：先记住位置，等 metadata 到了再跳。
          this.pendingSeek = Math.max(0, seconds)
          this.pendingSeekRatio = null
          this.lastSeekTarget = this.pendingSeek
          this.lastSeekAt = Date.now()
          this.time = this.pendingSeek
          this.emit()
          return
        }
        // 不要贴到真正的 duration：拖到最右端时 currentTime = duration 会
        // 立刻触发 ended，自动切歌/循环，看起来就像“拖动后归零”。
        const target = Math.max(0, Math.min(seconds, Math.max(0, knownDuration - 0.35)))
        const nearEnd = target >= knownDuration - 2
        if (nativeDuration <= 0) {
          // 时长是接口给的，音频还没 metadata：先显示目标位置，等能 seek 了再补。
          this.pendingSeek = target
          this.seekNearEndAt = nearEnd ? Date.now() : 0
          this.lastSeekTarget = target
          this.lastSeekAt = Date.now()
          this.time = target
          this.emit()
          return
        }
        // Setting `audio.currentTime` can report 0 until the seek completes.
        // Keep the requested position optimistically and ignore timeupdate
        // events while the element is seeking, otherwise the controlled
        // slider snaps back to 0 and can seek the track back to the start.
        const token = ++this.seekToken
        this.seeking = true
        this.seekTarget = target
        this.seekAt = Date.now()
        this.lastSeekTarget = target
        this.lastSeekAt = this.seekAt
        this.seekRetries = 0
        this.pendingSeek = null
        this.pendingSeekRatio = null
        this.seekNearEndAt = nearEnd ? Date.now() : 0
        this.time = target
        this.emit()
        const clear = () => {
          if (this.audio === audio && this.seekToken === token) this.seeking = false
        }
        try {
          audio.addEventListener('seeked', clear, { once: true })
          audio.currentTime = target
          this.trace('seek-applied', { target, applied: audio.currentTime, audioDuration: audio.duration })
          // 某些视频的接口时长和音频真实时长有几秒误差：目标值没有贴到
          // 接口时长的末尾，但落到媒体元素的真实末尾，同样会立刻 ended。
          // 设置后按真实 currentTime 再判一次，补上“末尾”保护。
          if (Number.isFinite(audio.duration) && audio.currentTime >= audio.duration - 0.8) {
            this.seekNearEndAt = Date.now()
            this.lastSeekAt = Date.now()
          }
          window.setTimeout(clear, 1200)
        } catch {
          clear()
        }
      },

      seekRatio(ratio) {
        if (!Number.isFinite(ratio)) return
        const clamped = Math.max(0, Math.min(1, ratio))
        const duration = Number.isFinite(this.duration) && this.duration > 0 ? this.duration : 0
        if (duration > 0) {
          this.seek(duration * clamped)
          return
        }
        const audio = this.ensure()
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          this.seek(audio.duration * clamped)
          return
        }
        // 音频还在加载，先记比例；metadata 到了再按真实时长跳。
        this.pendingSeekRatio = clamped
        this.pendingSeek = null
        this.emit()
      },

      setVolume(value) {
        const volume = Math.max(0, Math.min(1, value))
        this.volume = volume
        this.ensure().volume = volume
        try {
          localStorage.setItem(VOLUME_KEY, String(volume))
        } catch {
          // Storage may be disabled; volume still works for this page.
        }
        this.emit()
      },

      removeAt(index) {
        if (index < 0 || index >= this.queue.length) return
        const wasCurrent = index === this.index
        this.queue = this.queue.filter((_, at) => at !== index)
        if (wasCurrent) {
          this.index = Math.min(this.index, this.queue.length - 1)
          this.load()
        } else if (index < this.index) {
          this.index -= 1
        }
        this.emit()
      },

      move(from, to) {
        if (from === to || from < 0 || to < 0 || from >= this.queue.length || to >= this.queue.length) return
        const next = this.queue.slice()
        const [item] = next.splice(from, 1)
        next.splice(to, 0, item)
        const current = this.current()
        this.queue = next
        this.index = current === null ? -1 : this.queue.indexOf(current)
        this.emit()
      },

      clear() {
        this.queue = []
        this.index = -1
        this.load(false)
      },
    }

    // 暴露一个只读调试句柄，自动化测试用它模拟“拖动时 duration 短暂变 0”
    // 这类媒体栈时序问题；业务代码不依赖它。
    try { window.__dshBiliPlayer = player } catch { /* non-browser context */ }

    // 播放状态分成两档：结构状态（队列/当前曲/播放中/音量/模式）和
    // 时钟（进度）。页面主体只订阅结构状态，避免每 250ms 把整页列表重绘一遍。
    function usePlayer() {
      const [snapshot, setSnapshot] = useState(() => player.snapshot ?? {
        queue: player.queue, index: player.index, volume: player.volume,
        mode: player.mode, time: 0, duration: 0, playing: false, buffering: false, error: '',
      })
      useEffect(() => player.subscribe(() => {
        setSnapshot((previous) => {
          const next = player.snapshot
          if (previous.queue === next.queue
            && previous.index === next.index
            && previous.volume === next.volume
            && previous.mode === next.mode
            && previous.playing === next.playing
            && previous.buffering === next.buffering
            && previous.error === next.error) return previous
          return next
        })
      }), [])
      return snapshot
    }

    function usePlayerClock() {
      const [clock, setClock] = useState(() => ({ time: player.time, duration: player.duration }))
      useEffect(() => player.subscribe(() => {
        setClock((previous) => (previous.time === player.time && previous.duration === player.duration
          ? previous
          : { time: player.time, duration: player.duration }))
      }), [])
      return clock
    }

    let pageMounts = 0
    const pageListeners = new Set()

    function changePageMount(delta) {
      pageMounts = Math.max(0, pageMounts + delta)
      for (const listener of pageListeners) listener()
    }

    function usePageMounted() {
      const [mounted, setMounted] = useState(pageMounts > 0)
      useEffect(() => {
        const listener = () => setMounted(pageMounts > 0)
        pageListeners.add(listener)
        listener()
        return () => { pageListeners.delete(listener) }
      }, [])
      return mounted
    }

    // ------------------------------------------------------------------ icons

    const PATHS = {
      play: 'M8 5v14l11-7z',
      pause: 'M6 5h4v14H6zm8 0h4v14h-4z',
      prev: 'M6 6h2v12H6zm3.5 6L18 6v12z',
      next: 'M16 6h2v12h-2zM14.5 12L6 6v12z',
      volume: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.06A4.5 4.5 0 0 0 16.5 12zM14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54z',
      mute: 'M3 9v6h4l5 5V4L7 9H3zm13.6 3l2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4z',
      queue: 'M3 6h13v2H3zm0 5h13v2H3zm0 5h9v2H3zm16-6v7.5a2.5 2.5 0 1 1-1.5-2.29V8h3v2z',
      refresh: 'M17.65 6.35A8 8 0 1 0 20 12h-2a6 6 0 1 1-1.76-4.24L13 11h7V4z',
      back: 'M15.4 7.4L14 6l-6 6 6 6 1.4-1.4L10.8 12z',
      plus: 'M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z',
      check: 'M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z',
      trash: 'M6 7h12v2H6zm2 3h8l-1 10H9zM9 4h6l1 2H8z',
      close: 'M18.3 5.7L12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7 4.3 4.3l6.3 6.3 6.3-6.3z',
      user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-4 0-7 2-7 4.5V21h14v-2.5C19 16 16 14 12 14z',
      search: 'M10 4a6 6 0 1 0 3.6 10.8l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z',
      music: 'M9 18.5A2.5 2.5 0 1 1 6.5 16c.55 0 1.05.18 1.5.48V6l9-2v3.2L10 8.7v9.8zM18 16.5a2.5 2.5 0 1 1-2.5-2.5c.55 0 1.05.18 1.5.48V4l1-.22v12.72z',
      chevron: 'M9 6l6 6-6 6-1.4-1.4L12.2 12 7.6 7.4z',
      repeat: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
      shuffle: 'M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z',
      download: 'M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z',
      glass: 'M12 2.7S6 9.2 6 14a6 6 0 0 0 12 0c0-4.8-6-11.3-6-11.3zm0 15.6a4.3 4.3 0 0 1-4.3-4.3c0-2.3 2.2-5.5 4.3-7.8 2.1 2.3 4.3 5.5 4.3 7.8A4.3 4.3 0 0 1 12 18.3z',
    }

    function Icon({ name, size = 16 }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto' },
      }, h('path', { d: PATHS[name] ?? PATHS.music, fill: 'currentColor' }))
    }

    function Logo({ size = 22 }) {
      return h('div', {
        className: 'bm-logo', style: { width: size, height: size, borderRadius: size * 0.28 },
        'aria-hidden': true,
      }, h(Icon, { name: 'music', size: size * 0.62 }))
    }

    // ------------------------------------------------------------------- copy

    const TABS = [
      { id: 'following', label: '关注' },
      { id: 'favorites', label: '收藏' },
      { id: 'search', label: '发现' },
      { id: 'lyrics', label: '歌词' },
      { id: 'mine', label: '我的' },
    ]

    const EMPTY = {
      following: { items: [], page: 1, more: false, loading: false, error: '' },
      favorites: { items: [], loading: false, error: '' },
      favoriteItems: { items: [], page: 1, more: false, loading: false, error: '' },
      up: { items: [], page: 1, more: false, loading: false, error: '' },
      discover: {
        hot: [], hotLoading: false, hotError: '',
        items: [], keyword: '', input: '',
        page: 1, more: false, loading: false, error: '',
      },
      library: { favorites: [], playlists: [], loading: true, error: '' },
      lyrics: { items: [], loading: false, error: '', message: '', bvid: '', language: '' },
      media: { downloads: [], cache: { count: 0, bytes: 0 }, root: '', cachePath: '', downloadPath: '', cacheTtlMs: 0, loading: true, error: '' },
    }

    const APPEARANCE_KEY = 'dsh-bili-music:appearance'
    const DEFAULT_APPEARANCE = { mode: 'glass', opacity: 68 }
    const BG_MODES = [
      { id: 'glass', label: '毛玻璃', note: '透出壁纸，带模糊' },
      { id: 'solid', label: '纯色', note: '跟随主题的实色底' },
      { id: 'clear', label: '完全透明', note: '只留文字和控件' },
    ]

    function readAppearance() {
      try {
        const raw = window.localStorage.getItem(APPEARANCE_KEY)
        if (raw === null) return DEFAULT_APPEARANCE
        const parsed = JSON.parse(raw)
        return {
          mode: BG_MODES.some((entry) => entry.id === parsed?.mode) ? parsed.mode : DEFAULT_APPEARANCE.mode,
          opacity: typeof parsed?.opacity === 'number' && parsed.opacity >= 10 && parsed.opacity <= 100
            ? Math.round(parsed.opacity) : DEFAULT_APPEARANCE.opacity,
        }
      } catch (error) {
        return DEFAULT_APPEARANCE
      }
    }

    function detectTheme() {
      try {
        if (document.body?.hasAttribute('data-ds-dark-theme')) return 'dark'
        if (document.documentElement.hasAttribute('data-ds-dark-theme')) return 'dark'
        return document.body?.getAttribute('data-ds-theme-source') === 'dark' ? 'dark' : 'light'
      } catch (error) {
        return 'dark'
      }
    }

    function AppearancePanel({ value, onChange, onClose }) {
      const clear = value.mode === 'clear'
      return h('div', {
        className: 'bm-theme-pop',
        onClick: (event) => event.stopPropagation(),
      },
      h('div', { className: 'bm-theme-head' },
        h('span', null, '外观'),
        h('button', { className: 'bm-icon-btn', type: 'button', title: '关闭', onClick: onClose }, h(Icon, { name: 'close', size: 13 }))),
      h('div', { className: 'bm-theme-modes' }, BG_MODES.map((entry) => h('button', {
        key: entry.id, type: 'button',
        className: `bm-theme-mode${value.mode === entry.id ? ' is-active' : ''}`,
        onClick: () => onChange(entry.id === 'solid' ? { mode: entry.id, opacity: 100 } : { mode: entry.id }),
      }, h('span', null, entry.label), h('small', null, entry.note)))),
      h('div', { className: 'bm-theme-opacity-head' },
        h('span', null, '不透明度'),
        h('b', null, clear ? '0%' : `${value.opacity}%`)),
      h('input', {
        className: 'bm-theme-range', type: 'range', min: 10, max: 100, step: 1,
        value: clear ? 0 : value.opacity, disabled: clear,
        onChange: (event) => onChange({ opacity: Number(event.target.value) }),
      }),
      h('div', { className: 'bm-theme-note' }, clear
        ? '完全透明时背景不参与渲染，只保留内容。'
        : '越低越透；切换 DSH 浅色/深色主题时会自动适配文字和边框。'),
      h('button', {
        className: 'bm-theme-reset', type: 'button',
        onClick: () => onChange({ ...DEFAULT_APPEARANCE }),
      }, '恢复默认'))
    }

    // ----------------------------------------------------------------- pieces

    function Cover({ track, size = 40 }) {
      const [failed, setFailed] = useState(false)
      const url = coverOf(track)
      return h('div', {
        className: 'bm-cover', style: { width: size, height: size, borderRadius: Math.max(6, size * 0.16) },
      },
      url === '' || failed ? h('span', { className: 'bm-cover-fallback' }, h(Icon, { name: 'music', size: size * 0.45 })) : null,
      url !== '' && !failed ? h('img', {
        src: url, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer',
        onError: () => setFailed(true),
      }) : null)
    }

    function Avatar({ user, size = 26 }) {
      const [failed, setFailed] = useState(false)
      const url = image(user?.face)
      return h('div', {
        className: 'bm-avatar', style: { width: size, height: size },
        title: user?.uname ?? '',
      },
      url === '' || failed ? h('span', null, (user?.uname ?? '?').slice(0, 1)) : null,
      url !== '' && !failed ? h('img', { src: url, alt: '', referrerPolicy: 'no-referrer', onError: () => setFailed(true) }) : null)
    }

    function Empty({ icon = 'music', title, note }) {
      return h('div', { className: 'bm-empty' },
        h('div', { className: 'bm-empty-icon' }, h(Icon, { name: icon, size: 26 })),
        h('div', { className: 'bm-empty-title' }, title),
        note ? h('div', { className: 'bm-empty-note' }, note) : null)
    }

    function Skeleton({ rows = 6 }) {
      return h('div', { className: 'bm-skeleton' },
        Array.from({ length: rows }, (_, index) => h('div', { className: 'bm-skeleton-row', key: index },
          h('div', { className: 'bm-skeleton-cover' }),
          h('div', { className: 'bm-skeleton-lines' },
            h('div', { className: 'bm-skeleton-line w80' }),
            h('div', { className: 'bm-skeleton-line w45' })))))
    }

    function ErrorBanner({ message, onRetry }) {
      if (!message) return null
      return h('div', { className: 'bm-error' },
        h('span', null, message),
        onRetry ? h('button', { className: 'bm-link', type: 'button', onClick: onRetry }, '重试') : null)
    }

    function TrackRow({ track, index, active, playing, onPlay, onAdd, onAuthor, favorite, onFavorite, onRemove, downloaded = false, downloading = false, onDownload, drag, selectable = false, selected = false, onSelect }) {
      const activate = () => {
        if (selectable) onSelect?.()
        else onPlay(index)
      }
      return h('div', {
        className: `bm-track${active ? ' is-active' : ''}${selectable ? ' is-selectable' : ''}${selected ? ' is-selected' : ''}`,
        role: 'button', tabIndex: 0,
        'aria-pressed': selectable ? Boolean(selected) : undefined,
        onClick: activate,
        onKeyDown: (event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            activate()
          }
        },
        ...(selectable ? {} : (drag ?? {})),
      },
      selectable ? h('span', {
        className: `bm-checkbox${selected ? ' is-on' : ''}`, 'aria-hidden': true,
      }, selected ? h(Icon, { name: 'check', size: 12 }) : null) : null,
      h(Cover, { track, size: 42 }),
      h('div', { className: 'bm-track-main' },
        h('div', { className: 'bm-track-title', title: track.title }, track.title),
        h('div', { className: 'bm-track-meta' },
          onAuthor !== undefined && track.mid > 0
            ? h('button', {
              className: 'bm-author-link', type: 'button', title: `查看 ${track.author} 的投稿`,
              onClick: (event) => { event.stopPropagation(); onAuthor(track) },
            }, track.author || 'B站')
            : h('span', { className: 'bm-track-author' }, track.author || 'B站'),
          track.duration ? h('span', { className: 'bm-dot' }, '·') : null,
          track.duration ? h('span', null, track.duration) : null)),
      active && playing ? h('span', { className: 'bm-eq', 'aria-label': '正在播放' }, h('i'), h('i'), h('i')) : null,
      !selectable && onRemove ? h('button', {
        className: 'bm-icon-btn bm-remove', type: 'button', title: '从歌单移除',
        onClick: (event) => { event.stopPropagation(); onRemove(track) },
      }, h(Icon, { name: 'close', size: 13 })) : null,
      !selectable && onFavorite ? h('button', {
        className: `bm-icon-btn bm-fav${favorite ? ' is-on' : ''}`, type: 'button',
        title: favorite ? '取消收藏' : '收藏到我的音乐', 'aria-pressed': Boolean(favorite),
        onClick: (event) => { event.stopPropagation(); onFavorite(track) },
      }, favorite ? '♥' : '♡') : null,
      !selectable && onDownload ? h('button', {
        className: `bm-icon-btn bm-dl${downloaded ? ' is-on' : ''}`, type: 'button',
        title: downloaded ? '已下载到本地' : '下载到本地', disabled: downloading,
        onClick: (event) => { event.stopPropagation(); onDownload(track) },
      }, downloading ? '…' : h(Icon, { name: downloaded ? 'check' : 'download', size: 14 })) : null,
      !selectable && onAdd ? h('button', {
        className: 'bm-icon-btn bm-add', type: 'button', title: '加入队列或歌单',
        onClick: (event) => { event.stopPropagation(); onAdd(track) },
      }, h(Icon, { name: 'plus', size: 15 })) : null)
    }

    function PlayAll({ label = '播放全部', onClick, loading = false, disabled = false }) {
      return h('button', { className: `bm-playall${loading ? ' is-loading' : ''}`, type: 'button', onClick, disabled: disabled || loading },
        h(Icon, { name: 'play', size: 13 }), loading ? '加载全部…' : label)
    }

    function HeaderPlayer() {
      const snapshot = usePlayer()
      const clock = usePlayerClock()
      const onPage = usePageMounted()
      const track = snapshot.queue[snapshot.index] ?? null
      if (onPage || track === null) return null
      const progress = clock.duration > 0 ? Math.min(100, (clock.time / clock.duration) * 100) : 0
      return h('div', { className: 'bm-top-player', title: track.title },
        h('style', null, TOP_STYLE),
        h(Cover, { track, size: 26 }),
        h('div', { className: 'bm-top-meta' },
          h('div', { className: 'bm-top-title' }, track.title),
          h('div', { className: 'bm-top-sub' },
            `${track.author || 'B站'} · ${durationText(clock.time)} / ${durationText(clock.duration)}`)),
        h('div', { className: 'bm-top-controls' },
          h('button', { className: 'bm-icon-btn', type: 'button', title: '上一首', onClick: () => player.prev() }, h(Icon, { name: 'prev', size: 14 })),
          h('button', {
            className: 'bm-top-play', type: 'button', title: snapshot.playing ? '暂停' : '播放',
            onClick: () => player.toggle(),
          }, h(Icon, { name: snapshot.playing ? 'pause' : 'play', size: 13 })),
          h('button', { className: 'bm-icon-btn', type: 'button', title: '下一首', onClick: () => player.next() }, h(Icon, { name: 'next', size: 14 }))),
        h('div', { className: 'bm-top-progress', 'aria-hidden': true }, h('i', { style: { width: `${progress}%` } })))
    }

    function LyricsList({ items }) {
      const clock = usePlayerClock()
      const activeRef = useRef(null)
      let active = -1
      for (let index = 0; index < items.length; index += 1) {
        if (items[index].time <= clock.time + 0.2) active = index
        else break
      }
      useEffect(() => {
        const node = activeRef.current
        const container = node?.parentElement
        if (node === null || container === null || container === undefined) return
        const box = container.getBoundingClientRect()
        const line = node.getBoundingClientRect()
        // 只在当前行快滚出视野时跟一下，手动向上翻歌词时不会被一直拽回来。
        if (line.top < box.top + 48 || line.bottom > box.bottom - 48) {
          node.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
      }, [active])
      return h('div', { className: 'bm-lyrics', role: 'list' }, items.map((line, index) => {
        const isActive = index === active
        return h('button', {
          key: `${index}:${line.time}`,
          className: `bm-lyric${isActive ? ' is-active' : ''}`,
          type: 'button', role: 'listitem',
          ref: isActive ? (node) => { activeRef.current = node } : undefined,
          onClick: () => {
            player.seek(line.time + 0.02)
            if (!player.playing) player.play()
          },
        }, line.text)
      }))
    }

    // ------------------------------------------------------------------ login

    function LoginCard({ qr, state, error, onRefresh, onBrowserLogin, browserLogin }) {
      const text = {
        loading: '正在获取登录二维码…',
        waiting: '打开 B站 App 扫一扫',
        scanned: '扫码成功，请在手机上确认',
        expired: '二维码已过期，点下面刷新',
        error: '登录服务连接失败',
      }[state] ?? '打开 B站 App 扫一扫'
      return h('div', { className: 'bm-login' },
        h('div', { className: 'bm-login-brand' }, h(Logo, { size: 34 }), h('div', null,
          h('div', { className: 'bm-login-title' }, 'B站音乐'),
          h('div', { className: 'bm-login-sub' }, '登录后同步关注与收藏'))),
        h('div', { className: 'bm-qr' },
          state === 'loading' ? h('div', { className: 'bm-qr-loading' }, h('span', { className: 'bm-spinner' })) : null,
          state === 'expired' ? h('div', { className: 'bm-qr-expired' }, h(Icon, { name: 'refresh', size: 26 })) : null,
          qr && state !== 'expired' && state !== 'loading' ? h('div', {
            className: 'bm-qr-svg', dangerouslySetInnerHTML: { __html: qr.svg },
          }) : null),
        h('div', { className: 'bm-login-status' }, state === 'waiting' || state === 'scanned' ? h('span', { className: `bm-dot-live${state === 'scanned' ? ' is-ok' : ''}` }) : null, text),
        error ? h('div', { className: 'bm-login-error' }, error) : null,
        h('button', {
          className: 'bm-btn', type: 'button', onClick: onBrowserLogin,
          disabled: browserLogin === 'starting' || browserLogin === 'waiting',
        }, browserLogin === 'waiting' ? '等待浏览器里完成登录…' : '在浏览器中扫码登录'),
        h('button', { className: 'bm-btn ghost', type: 'button', onClick: onRefresh, disabled: state === 'loading' },
          state === 'expired' ? '刷新二维码' : '刷新二维码'),
        browserLogin === 'waiting' ? h('div', { className: 'bm-login-hint' }, '已打开一个独立的 B站登录窗口，扫码确认后它会自动关闭。') : null,
        h('div', { className: 'bm-login-note' }, '扫码一次即可，登录会保存在本机，重启 DSH 后自动恢复。扫码会同时登录 bilibili.com 网页端，可随时退出。'))
    }

    // ------------------------------------------------------------------- body

    function ProgressSlider({ time, duration, resetKey, onSeek }) {
      const [dragRatio, setDragRatio] = useState(null)
      const dragRef = useRef(null)
      const barRef = useRef(null)
      const max = Math.max(duration, 1)
      useEffect(() => {
        dragRef.current = null
        setDragRatio(null)
      }, [resetKey])
      // 拖动时存“比例”而不是绝对秒数：歌曲 metadata 往往在拖动过程中才
      // 从 0 变成真实时长，如果存的是秒数，松手时会被新的 max 截成 0~1 秒，
      // 表现就是一松手回到开头、重新缓冲。
      const shown = dragRatio !== null ? Math.min(max, dragRatio * max) : Math.min(time, max)
      const percent = Math.max(0, Math.min(100, (shown / max) * 100))
      const updateDrag = (ratio) => {
        dragRef.current = ratio
        setDragRatio(ratio)
      }
      const ratioAt = (event) => {
        const box = barRef.current?.getBoundingClientRect()
        if (box === undefined || box.width <= 0) return dragRef.current ?? (shown / max)
        const clientX = Number(event.clientX)
        // 鼠标被拖出窗口/指针捕获丢失时，Electron 可能给一个 0 或 NaN 的
        // clientX；如果照着算会得到 0，表现为“一松手就归零”。此时退回
        // 最后一次有效拖动位置。
        if (!Number.isFinite(clientX) || clientX <= 0) return dragRef.current ?? (shown / max)
        return Math.max(0, Math.min(1, (clientX - box.left) / box.width))
      }
      const commitRatio = (ratio) => {
        dragRef.current = null
        setDragRatio(null)
        onSeek(Math.max(0, Math.min(1, ratio)))
      }
      const keySeek = (event) => {
        const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
        if (!keys.includes(event.key)) return
        event.preventDefault()
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 5 : max * 0.1
        let next = shown
        if (event.key === 'ArrowLeft') next -= step
        if (event.key === 'ArrowRight') next += step
        if (event.key === 'Home') next = 0
        if (event.key === 'End') next = max
        commitRatio(next / max)
      }
      return h('div', {
        className: 'bm-progress', ref: barRef, role: 'slider', tabIndex: 0,
        'aria-label': '播放进度', 'aria-valuemin': 0, 'aria-valuemax': Math.round(max),
        'aria-valuenow': Math.round(shown), 'aria-valuetext': `${durationText(shown)} / ${durationText(duration)}`,
        onPointerDown: (event) => {
          event.currentTarget.focus()
          try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* not fatal */ }
          updateDrag(ratioAt(event))
          // Clicking (not dragging) should still commit on pointerup.
          event.preventDefault()
        },
        onPointerMove: (event) => {
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) updateDrag(ratioAt(event))
        },
        onPointerUp: (event) => {
          // 用最后一次有效的拖动比例，不要用 pointerup 的坐标重算：
          // 指针在窗口外松开时，坐标可能是 0/NaN。
          const ratio = dragRef.current ?? ratioAt(event)
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* not fatal */ }
          commitRatio(ratio)
        },
        onPointerCancel: (event) => {
          try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* not fatal */ }
          dragRef.current = null
          setDragRatio(null)
        },
        onKeyDown: keySeek,
      },
      h('div', { className: 'bm-progress-track', 'aria-hidden': true }, h('i', { style: { width: `${percent}%` } })),
      h('span', { className: 'bm-progress-thumb', style: { left: `${percent}%` }, 'aria-hidden': true }))
    }

    function PlayerBar({ snapshot, track, queueOpen, onToggleQueue, onCycleMode }) {
      const clock = usePlayerClock()
      const modeLabel = MODE_LABELS[snapshot.mode] ?? MODE_LABELS.list
      return h('div', { className: 'bm-player' },
        h('div', { className: 'bm-progress-row' },
          h(ProgressSlider, {
            time: clock.time,
            duration: clock.duration,
            resetKey: `${snapshot.index}:${track?.bvid ?? ''}`,
            onSeek: (ratio) => player.seekRatio(ratio),
          }),
          h('span', { className: 'bm-time' }, `${durationText(clock.time)} / ${durationText(clock.duration)}`)),
        h('div', { className: 'bm-player-main' },
          h('div', { className: 'bm-player-info' },
            track !== null ? h(Cover, { track, size: 38 }) : h('div', { className: 'bm-cover bm-cover-empty' }, h(Icon, { name: 'music', size: 18 })),
            h('div', { className: 'bm-player-text' },
              h('div', { className: 'bm-player-title', title: track?.title ?? '还没有播放' }, track?.title ?? '还没有播放'),
              h('div', { className: 'bm-player-sub' }, snapshot.error || (snapshot.buffering ? '缓冲中…' : (track?.author ?? '从关注、收藏或我的里选一首'))))),
          h('div', { className: 'bm-controls' },
            h('button', { className: 'bm-icon-btn', type: 'button', title: '上一首', onClick: () => player.prev() }, h(Icon, { name: 'prev', size: 17 })),
            h('button', {
              className: 'bm-play-btn', type: 'button', title: snapshot.playing ? '暂停' : '播放',
              onClick: () => player.toggle(), disabled: track === null,
            }, h(Icon, { name: snapshot.playing ? 'pause' : 'play', size: 18 })),
            h('button', { className: 'bm-icon-btn', type: 'button', title: '下一首', onClick: () => player.next() }, h(Icon, { name: 'next', size: 17 })),
            h('button', {
              className: 'bm-icon-btn bm-mode-btn', type: 'button',
              title: `播放模式：${modeLabel}（点击切换）`,
              'aria-label': `播放模式：${modeLabel}`,
              onClick: onCycleMode,
            },
            h(Icon, { name: snapshot.mode === 'shuffle' ? 'shuffle' : 'repeat', size: 16 }),
            snapshot.mode === 'one' ? h('span', { className: 'bm-mode-one', 'aria-hidden': true }, '1') : null),
            h('div', { className: 'bm-volume' },
              h('button', {
                className: 'bm-icon-btn', type: 'button', title: '音量',
                onClick: () => player.setVolume(snapshot.volume > 0 ? 0 : 0.8),
              }, h(Icon, { name: snapshot.volume > 0 ? 'volume' : 'mute', size: 16 })),
              h('input', {
                className: 'bm-volume-range', type: 'range', min: 0, max: 1, step: 0.01,
                value: snapshot.volume, onChange: (event) => player.setVolume(Number(event.target.value)),
                'aria-label': '音量',
              })),
            h('button', {
              className: 'bm-icon-btn', type: 'button', title: '播放队列', 'aria-pressed': queueOpen,
              onClick: onToggleQueue,
            }, h(Icon, { name: 'queue', size: 16 }), snapshot.queue.length > 0 ? h('span', { className: 'bm-icon-badge' }, snapshot.queue.length) : null))))
    }

    function BiliMusicBody(props) {
      const { useTabInfo } = props
      const inline = props?.inline === true
      const info = typeof useTabInfo === 'function' ? useTabInfo() : null
      const tabId = info?.tab?.id

      const [me, setMe] = useState(null)
      const [authLoading, setAuthLoading] = useState(true)
      const [authError, setAuthError] = useState('')
      const [qr, setQr] = useState(null)
      const [qrState, setQrState] = useState('loading')
      const [qrError, setQrError] = useState('')
      const [browserLogin, setBrowserLogin] = useState('')
      const [tab, setTab] = useState('following')
      const [queueOpen, setQueueOpen] = useState(false)
      const [following, setFollowing] = useState(EMPTY.following)
      const [query, setQuery] = useState('')
      const [upView, setUpView] = useState(null)
      const [up, setUp] = useState(EMPTY.up)
      const [folders, setFolders] = useState(EMPTY.favorites)
      const [favView, setFavView] = useState(null)
      const [favItems, setFavItems] = useState(EMPTY.favoriteItems)
      const [discover, setDiscover] = useState(EMPTY.discover)
      const [library, setLibrary] = useState(EMPTY.library)
      const [media, setMedia] = useState(EMPTY.media)
      const [downloading, setDownloading] = useState(() => new Set())
      const [tasks, setTasks] = useState([])
      const activeTaskCount = tasks.filter((task) => task.status === 'queued' || task.status === 'running').length
      const [downloadOpen, setDownloadOpen] = useState(false)
      const [lyrics, setLyrics] = useState(EMPTY.lyrics)
      const [mineView, setMineView] = useState(null)
      const [addTarget, setAddTarget] = useState(null)
      const [addName, setAddName] = useState('')
      const [selectMode, setSelectMode] = useState(false)
      const [selected, setSelected] = useState(() => new Set())
      const [batchAdd, setBatchAdd] = useState(null)
      const [batchAddName, setBatchAddName] = useState('')
      const [batchDownloading, setBatchDownloading] = useState(false)
      const [allBusy, setAllBusy] = useState('')
      const [prompt, setPrompt] = useState(null)
      const [dragging, setDragging] = useState(null)
      const [toast, setToast] = useState('')
      const [modal, setModal] = useState(null)
      const [appearance, setAppearance] = useState(readAppearance)
      const [appearanceOpen, setAppearanceOpen] = useState(false)
      const [theme, setTheme] = useState(detectTheme)
      const hasActiveDownloads = tasks.some((task) => task.status === 'queued' || task.status === 'running')
      const snapshot = usePlayer()
      const track = snapshot.queue[snapshot.index] ?? null
      const alive = useRef(true)
      const lyricsCache = useRef(new Map())
      const finishedTasks = useRef(new Set())

      useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      useEffect(() => {
        if (inline) return undefined
        changePageMount(1)
        return () => { changePageMount(-1) }
      }, [inline])

      useEffect(() => {
        const update = () => setTheme(detectTheme())
        update()
        const observer = new MutationObserver(update)
        const targets = [document.documentElement, document.body].filter(Boolean)
        for (const target of targets) {
          observer.observe(target, {
            attributes: true,
            attributeFilter: ['data-ds-dark-theme', 'data-ds-theme-source'],
          })
        }
        return () => observer.disconnect()
      }, [])

      const updateAppearance = useCallback((patch) => {
        setAppearance((previous) => {
          const next = { ...previous, ...patch }
          try { window.localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next)) } catch (error) { /* localStorage 不可用时只改内存 */ }
          return next
        })
      }, [])

      const showToast = useCallback((message) => {
        setToast(message)
        window.setTimeout(() => {
          if (alive.current) setToast((current) => (current === message ? '' : current))
        }, 2200)
      }, [])

      const loadMe = useCallback(async () => {
        setAuthLoading(true)
        setAuthError('')
        try {
          const result = await request('/me')
          if (!alive.current) return
          if (result.loggedIn === true) setMe(result.user)
          else setMe(null)
        } catch (error) {
          if (alive.current) setAuthError(error.message)
        } finally {
          if (alive.current) setAuthLoading(false)
        }
      }, [])

      const loadLibrary = useCallback(async () => {
        setLibrary((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await request('/library')
          if (!alive.current) return
          setLibrary({
            favorites: Array.isArray(result.favorites) ? result.favorites : [],
            playlists: Array.isArray(result.playlists) ? result.playlists : [],
            loading: false,
            error: '',
          })
        } catch (error) {
          if (!alive.current) return
          setLibrary((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      const loadMedia = useCallback(async () => {
        setMedia((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await request('/media')
          if (!alive.current) return
          setMedia({
            downloads: Array.isArray(result.downloads) ? result.downloads : [],
            cache: result.cache ?? { count: 0, bytes: 0 },
            root: result.root ?? '',
            cachePath: result.cachePath ?? '',
            downloadPath: result.downloadPath ?? '',
            cacheTtlMs: Number(result.cacheTtlMs) || 0,
            loading: false,
            error: '',
          })
        } catch (error) {
          if (!alive.current) return
          setMedia((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      const loadDownloadTasks = useCallback(async () => {
        try {
          const result = await request('/download/tasks')
          if (!alive.current) return
          const next = Array.isArray(result.tasks) ? result.tasks : []
          setTasks(next)
          const active = new Set(next
            .filter((task) => task.status === 'queued' || task.status === 'running')
            .map((task) => task.bvid))
          setDownloading(active)
          const newlyDone = next.filter((task) => task.status === 'done' && !finishedTasks.current.has(task.id))
          for (const task of newlyDone) finishedTasks.current.add(task.id)
          if (newlyDone.length > 0) await loadMedia()
        } catch {
          // 下载列表只是辅助信息，拉取失败不打断播放或浏览。
        }
      }, [loadMedia])

      const downloadTrack = useCallback(async (target) => {
        if (!target?.bvid) return
        if (media.downloads.some((item) => item.bvid === target.bvid)) {
          showToast('已经下载过了')
          return
        }
        if (downloading.has(target.bvid)) return
        setDownloading((previous) => {
          const next = new Set(previous)
          next.add(target.bvid)
          return next
        })
        try {
          const result = await request('/download/task', {
            method: 'POST',
            body: { bvid: target.bvid, title: target.title, cid: target.cid, author: target.author },
          })
          if (!alive.current) return
          if (result.task) {
            setTasks((previous) => [result.task, ...previous.filter((task) => task.id !== result.task.id)])
          }
          setDownloadOpen(true)
          setQueueOpen(false)
        } catch (error) {
          if (alive.current) {
            setDownloading((previous) => {
              const next = new Set(previous)
              next.delete(target.bvid)
              return next
            })
            showToast(error.message)
          }
        }
      }, [media.downloads, downloading, showToast])

      useEffect(() => {
        loadDownloadTasks()
      }, [loadDownloadTasks])

      useEffect(() => {
        if (!hasActiveDownloads && !downloadOpen) return undefined
        const timer = window.setInterval(() => { loadDownloadTasks() }, 900)
        return () => { window.clearInterval(timer) }
      }, [hasActiveDownloads, downloadOpen, loadDownloadTasks])

      const openDownloads = useCallback(async () => {
        try {
          await request('/media/open', { method: 'POST' })
        } catch (error) {
          showToast(error.message)
        }
      }, [showToast])

      const clearCache = useCallback(async () => {
        try {
          const result = await request('/cache/clear', { method: 'POST' })
          if (!alive.current) return
          showToast(result.removed > 0 ? `已清理 ${result.removed} 首缓存` : '缓存已经是空的')
          await loadMedia()
        } catch (error) {
          if (alive.current) showToast(error.message)
        }
      }, [showToast, loadMedia])

      const loadLyrics = useCallback(async (target) => {
        if (target === null) {
          setLyrics(EMPTY.lyrics)
          return
        }
        const key = target.bvid
        const cached = lyricsCache.current.get(key)
        if (cached !== undefined) {
          setLyrics(cached)
          return
        }
        setLyrics({ ...EMPTY.lyrics, loading: true, bvid: key })
        try {
          const result = await request(`/lyrics?bvid=${encodeURIComponent(key)}`)
          if (!alive.current) return
          const value = {
            items: Array.isArray(result.items) ? result.items : [],
            language: result.language ?? '',
            message: result.message ?? '',
            bvid: key,
            loading: false,
            error: '',
          }
          lyricsCache.current.set(key, value)
          setLyrics(value)
        } catch (error) {
          if (!alive.current) return
          setLyrics({ ...EMPTY.lyrics, bvid: key, loading: false, error: error.message })
        }
      }, [])

      useEffect(() => {
        if (tab !== 'lyrics') return
        loadLyrics(track)
      }, [tab, track?.bvid, loadLyrics])

      const startQr = useCallback(async () => {
        setQr(null)
        setQrState('loading')
        setQrError('')
        try {
          const result = await request('/qr')
          if (!alive.current) return
          setQr({ key: result.key, svg: result.svg })
          setQrState('waiting')
        } catch (error) {
          if (!alive.current) return
          setQrState('error')
          setQrError(error.message)
        }
      }, [])

      useEffect(() => { loadMe() }, [loadMe])
      useEffect(() => { loadLibrary() }, [loadLibrary])
      useEffect(() => { loadMedia() }, [loadMedia])

      const startBrowserLogin = useCallback(async () => {
        setBrowserLogin('starting')
        setQrError('')
        try {
          await request('/login/browser', { method: 'POST' })
          if (alive.current) setBrowserLogin('waiting')
        } catch (error) {
          if (!alive.current) return
          setBrowserLogin('')
          setQrError(error.message)
        }
      }, [])

      useEffect(() => {
        if (browserLogin !== 'waiting') return undefined
        let stopped = false
        const timer = window.setInterval(async () => {
          try {
            const result = await request('/me')
            if (stopped || !alive.current) return
            if (result.loggedIn === true) {
              setMe(result.user)
              setBrowserLogin('')
            }
          } catch {
            // The browser window is still open; keep waiting.
          }
        }, 2000)
        return () => {
          stopped = true
          window.clearInterval(timer)
        }
      }, [browserLogin])

      useEffect(() => {
        if (authLoading || me !== null || qr !== null || qrState === 'expired' || qrState === 'error') return
        startQr()
      }, [authLoading, me, qr, qrState, startQr])

      useEffect(() => {
        if (me !== null || qr === null) return undefined
        let stopped = false
        let timer = null
        const poll = async () => {
          try {
            const result = await request(`/qr/poll?key=${encodeURIComponent(qr.key)}`)
            if (stopped) return
            if (result.status === 'ok') {
              setMe(result.user)
              setQr(null)
              setQrState('waiting')
              return
            }
            if (result.status === 'expired') {
              setQrState('expired')
              return
            }
            if (result.status === 'scanned') setQrState('scanned')
          } catch (error) {
            if (stopped) return
            setQrError(error.message)
          }
          if (!stopped) timer = window.setTimeout(poll, 1800)
        }
        timer = window.setTimeout(poll, 1200)
        return () => {
          stopped = true
          if (timer !== null) window.clearTimeout(timer)
        }
      }, [me, qr])

      const loadFollowing = useCallback(async (page, append) => {
        setFollowing((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await request(`/following?page=${page}`)
          if (!alive.current) return
          setFollowing((previous) => ({
            items: append ? previous.items.concat(result.items) : result.items,
            page, more: result.more, loading: false, error: '',
          }))
        } catch (error) {
          if (!alive.current) return
          setFollowing((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      const loadFolders = useCallback(async () => {
        setFolders((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await request('/favorites')
          if (!alive.current) return
          setFolders({ items: result.items, loading: false, error: '' })
        } catch (error) {
          if (!alive.current) return
          setFolders((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      const loadUp = useCallback(async (mid, page, append) => {
        setUp((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await request(`/up?mid=${mid}&page=${page}`)
          if (!alive.current) return
          setUp((previous) => ({
            items: append ? previous.items.concat(result.items) : result.items,
            page, more: result.more, loading: false, error: '',
          }))
        } catch (error) {
          if (!alive.current) return
          setUp((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      const loadFavItems = useCallback(async (id, page, append) => {
        setFavItems((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const result = await request(`/favorite?id=${id}&page=${page}`)
          if (!alive.current) return
          setFavItems((previous) => ({
            items: append ? previous.items.concat(result.items) : result.items,
            page, more: result.more, loading: false, error: '',
          }))
        } catch (error) {
          if (!alive.current) return
          setFavItems((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      const searchSeq = useRef(0)

      const loadHot = useCallback(async () => {
        const seq = ++searchSeq.current
        setDiscover((previous) => ({ ...previous, hotLoading: true, hotError: '' }))
        try {
          const result = await request('/popular')
          if (!alive.current || seq !== searchSeq.current) return
          setDiscover((previous) => ({ ...previous, hot: result.items, hotLoading: false }))
        } catch (error) {
          if (!alive.current || seq !== searchSeq.current) return
          setDiscover((previous) => ({ ...previous, hotLoading: false, hotError: error.message }))
        }
      }, [])

      const runSearch = useCallback(async (rawKeyword, page = 1, append = false) => {
        const keyword = rawKeyword.trim()
        if (keyword === '') return
        const seq = ++searchSeq.current
        setDiscover((previous) => ({
          ...previous, keyword, input: rawKeyword, loading: true, error: '',
          page: append ? previous.page : 1,
          items: append ? previous.items : [],
        }))
        try {
          const result = await request(`/search?keyword=${encodeURIComponent(keyword)}&page=${page}`)
          if (!alive.current || seq !== searchSeq.current) return
          setDiscover((previous) => ({
            ...previous,
            items: append ? previous.items.concat(result.items) : result.items,
            page, more: result.more, loading: false, error: '',
          }))
        } catch (error) {
          if (!alive.current || seq !== searchSeq.current) return
          setDiscover((previous) => ({ ...previous, loading: false, error: error.message }))
        }
      }, [])

      useEffect(() => {
        if (me === null) return
        loadFollowing(1, false)
        loadFolders()
      }, [me, loadFollowing, loadFolders])

      useEffect(() => {
        if (me === null) return
        if (discover.hot.length > 0 || discover.hotLoading || discover.hotError !== '') return
        loadHot()
      }, [me, discover.hot.length, discover.hotLoading, discover.hotError, loadHot])

      const openUp = useCallback((user) => {
        setUpView(user)
        setUp(EMPTY.up)
        setQuery('')
        loadUp(user.mid, 1, false)
      }, [loadUp])

      const openAuthor = useCallback((track) => {
        if (typeof track.mid !== 'number' || track.mid <= 0) return
        setUpView({ mid: track.mid, uname: track.author, face: track.face, sign: '' })
        setUp(EMPTY.up)
        loadUp(track.mid, 1, false)
      }, [loadUp])

      const openFolder = useCallback((folder) => {
        setFavView(folder)
        setFavItems(EMPTY.favoriteItems)
        loadFavItems(folder.id, 1, false)
      }, [loadFavItems])

      const playList = useCallback((tracks, start) => {
        player.playList(tracks, start)
        showToast(`开始播放：${tracks[start]?.title ?? ''}`)
      }, [showToast])

      // 「播放全部」不能只播已经加载的几十条：先开始播当前列表，再把剩余分页边拉边追加进队列。
      const playAllUp = useCallback(async () => {
        if (upView === null || allBusy !== '') return
        const mid = upView.mid
        setAllBusy('up')
        setUp((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const entries = up.items.slice()
          const seen = new Set(entries.map((video) => video.bvid))
          const initialTracks = entries.filter(playableVideo).map((video) => fromVideo(video, upView.uname))
          let started = false
          let trackCount = initialTracks.length
          if (initialTracks.length > 0) {
            playList(initialTracks, 0)
            started = true
          }
          let page = up.page
          let more = up.more
          while (more && page < 200) {
            const result = await request(`/up?mid=${mid}&page=${page + 1}&ps=50`)
            if (!alive.current) return
            const added = []
            for (const video of result.items) {
              if (seen.has(video.bvid)) continue
              seen.add(video.bvid)
              entries.push(video)
              if (playableVideo(video)) added.push(fromVideo(video, upView.uname))
            }
            page += 1
            more = result.more
            if (added.length > 0) {
              trackCount += added.length
              player.add(added)
            }
            setUp((previous) => ({ ...previous, items: entries.slice(), page, more, loading: true }))
          }
          setUp({ items: entries, page, more, loading: false, error: '' })
          if (!started) {
            const tracks = entries.filter(playableVideo).map((video) => fromVideo(video, upView.uname))
            if (tracks.length === 0) {
              showToast('这个 UP 没有可播放的视频')
              return
            }
            playList(tracks, 0)
            trackCount = tracks.length
          }
          showToast(`已加载全部 ${trackCount} 首`)
        } catch (error) {
          setUp((previous) => ({ ...previous, loading: false, error: error.message }))
        } finally {
          if (alive.current) setAllBusy('')
        }
      }, [upView, up, allBusy, playList, showToast, player])

      const playAllFav = useCallback(async () => {
        if (favView === null || allBusy !== '') return
        const id = favView.id
        setAllBusy('fav')
        setFavItems((previous) => ({ ...previous, loading: true, error: '' }))
        try {
          const entries = favItems.items.slice()
          const seen = new Set(entries.map((video) => video.bvid))
          const initialTracks = entries.filter(playableVideo).map((video) => fromVideo(video, video.author))
          let started = false
          let trackCount = initialTracks.length
          if (initialTracks.length > 0) {
            playList(initialTracks, 0)
            started = true
          }
          let page = favItems.page
          let more = favItems.more
          while (more && page < 500) {
            const result = await request(`/favorite?id=${id}&page=${page + 1}&ps=40`)
            if (!alive.current) return
            const added = []
            for (const video of result.items) {
              if (seen.has(video.bvid)) continue
              seen.add(video.bvid)
              entries.push(video)
              if (playableVideo(video)) added.push(fromVideo(video, video.author))
            }
            page += 1
            more = result.more
            if (added.length > 0) {
              trackCount += added.length
              player.add(added)
            }
            setFavItems((previous) => ({ ...previous, items: entries.slice(), page, more, loading: true }))
          }
          setFavItems({ items: entries, page, more, loading: false, error: '' })
          if (!started) {
            const tracks = entries.filter(playableVideo).map((video) => fromVideo(video, video.author))
            if (tracks.length === 0) {
              showToast('这个收藏夹没有可播放的视频')
              return
            }
            playList(tracks, 0)
            trackCount = tracks.length
          }
          showToast(`已加载全部 ${trackCount} 首`)
        } catch (error) {
          setFavItems((previous) => ({ ...previous, loading: false, error: error.message }))
        } finally {
          if (alive.current) setAllBusy('')
        }
      }, [favView, favItems, allBusy, playList, showToast, player])

      const addTrack = useCallback((item) => {
        player.add([item])
        showToast('已加入队列')
      }, [showToast])

      const toggleFavorite = useCallback(async (item) => {
        const favored = library.favorites.some((entry) => entry.bvid === item.bvid)
        try {
          await request('/library/favorite', { method: 'POST', body: { track: item, favorite: !favored } })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            favorites: favored
              ? previous.favorites.filter((entry) => entry.bvid !== item.bvid)
              : [item, ...previous.favorites.filter((entry) => entry.bvid !== item.bvid)],
          }))
          showToast(favored ? '已取消收藏' : '已收藏')
        } catch (error) {
          showToast(error.message)
        }
      }, [library.favorites, showToast])

      const openAddDialog = useCallback((item) => {
        setAddName('')
        setAddTarget(item)
      }, [])

      const closeAddDialog = useCallback(() => {
        setAddTarget(null)
        setAddName('')
      }, [])

      const addToPlaylist = useCallback(async (playlist, item) => {
        try {
          const result = await request('/library/playlists/add', { method: 'POST', body: { id: playlist.id, track: item } })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            playlists: previous.playlists.map((entry) => (entry.id === result.playlist.id ? result.playlist : entry)),
          }))
          closeAddDialog()
          showToast(`已加入《${result.playlist.name}》`)
        } catch (error) {
          showToast(error.message)
        }
      }, [closeAddDialog, showToast])

      const createPlaylist = useCallback(async (name, item) => {
        const result = await request('/library/playlists', { method: 'POST', body: { name } })
        let playlist = result.playlist
        if (item !== null && item !== undefined) {
          const added = await request('/library/playlists/add', { method: 'POST', body: { id: playlist.id, track: item } })
          playlist = added.playlist
        }
        if (alive.current) {
          setLibrary((previous) => ({
            ...previous,
            playlists: [playlist, ...previous.playlists.filter((entry) => entry.id !== playlist.id)],
          }))
        }
        return playlist
      }, [])

      const createAndAdd = useCallback(async () => {
        const name = addName.trim()
        if (name === '') {
          showToast('先给歌单起个名字')
          return
        }
        if (addTarget === null) return
        try {
          await createPlaylist(name, addTarget)
          closeAddDialog()
          showToast(`已加入《${name}》`)
        } catch (error) {
          showToast(error.message)
        }
      }, [addName, addTarget, createPlaylist, closeAddDialog, showToast])

      const removeFromPlaylist = useCallback(async (playlist, item) => {
        try {
          const result = await request('/library/playlists/remove', { method: 'POST', body: { id: playlist.id, bvid: item.bvid } })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            playlists: previous.playlists.map((entry) => (entry.id === result.playlist.id ? result.playlist : entry)),
          }))
          showToast('已移出歌单')
        } catch (error) {
          showToast(error.message)
        }
      }, [showToast])

      const movePlaylistTrack = useCallback(async (playlist, from, to) => {
        if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return
        if (from < 0 || to < 0 || from >= playlist.tracks.length || to >= playlist.tracks.length) return
        const next = playlist.tracks.slice()
        const [moved] = next.splice(from, 1)
        next.splice(to, 0, moved)
        setDragging(null)
        setLibrary((previous) => ({
          ...previous,
          playlists: previous.playlists.map((entry) => (entry.id === playlist.id ? { ...entry, tracks: next } : entry)),
        }))
        try {
          const result = await request('/library/playlists/reorder', { method: 'POST', body: { id: playlist.id, from, to } })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            playlists: previous.playlists.map((entry) => (entry.id === result.playlist.id ? result.playlist : entry)),
          }))
        } catch (error) {
          showToast(error.message)
          loadLibrary()
        }
      }, [loadLibrary, showToast])

      const batchContext = (() => {
        if (me === null || tab === 'lyrics') return null
        if (upView !== null) return `up:${upView.mid}:${up.page}`
        if (tab === 'following') return null
        if (tab === 'favorites') return favView !== null ? `fav:${favView.id}:${favItems.page}` : null
        if (tab === 'search') return `discover:${discover.keyword}:${discover.page}`
        if (tab === 'mine') {
          if (mineView === null) return 'mine'
          return library.playlists.some((entry) => entry.id === mineView) ? `playlist:${mineView}` : null
        }
        return null
      })()
      let batchTracks = []
      if (batchContext !== null) {
        if (batchContext.startsWith('up:')) {
          batchTracks = up.items.filter(playableVideo).map((video) => fromVideo(video, upView.uname))
        } else if (batchContext.startsWith('fav:')) {
          batchTracks = favItems.items.filter(playableVideo).map((video) => fromVideo(video, video.author))
        } else if (batchContext.startsWith('discover:')) {
          const source = discover.keyword !== '' ? discover.items : discover.hot
          batchTracks = source.filter(playableVideo).map((video) => fromVideo(video, video.author))
        } else if (batchContext === 'mine') {
          batchTracks = library.favorites
        } else if (batchContext.startsWith('playlist:')) {
          const playlist = library.playlists.find((entry) => entry.id === mineView)
          batchTracks = playlist?.tracks ?? []
        }
      }
      const batchTotal = batchTracks.length
      const selectedTracks = batchTracks.filter((item) => selected.has(item.bvid))
      const allSelected = batchTotal > 0 && selectedTracks.length === batchTotal
      const canFavorite = batchContext !== null && batchContext !== 'mine'
      const canDelete = batchContext === 'mine' || (batchContext?.startsWith('playlist:') ?? false)
      const batchProps = (track) => ({
        selectable: selectMode && batchContext !== null,
        selected: selected.has(track.bvid),
        onSelect: () => toggleSelected(track.bvid),
      })
      const selectAllBatch = () => setSelected(new Set(batchTracks.map((item) => item.bvid)))

      useEffect(() => {
        setSelectMode(false)
        setSelected(new Set())
        setBatchAdd(null)
        setBatchAddName('')
      }, [batchContext])

      const toggleSelectMode = useCallback(() => {
        if (selectMode) {
          setSelectMode(false)
          setSelected(new Set())
          setBatchAdd(null)
          setBatchAddName('')
        } else {
          setSelectMode(true)
          setSelected(new Set())
        }
      }, [selectMode])

      const toggleSelected = useCallback((bvid) => {
        setSelected((current) => {
          const next = new Set(current)
          if (next.has(bvid)) next.delete(bvid)
          else next.add(bvid)
          return next
        })
      }, [])

      const clearBatch = useCallback(() => {
        setSelectMode(false)
        setSelected(new Set())
        setBatchAdd(null)
        setBatchAddName('')
      }, [])

      const batchDownload = useCallback(async () => {
        if (selectedTracks.length === 0 || batchDownloading) return
        const existing = new Set((media.downloads ?? []).map((item) => item.bvid))
        const pending = selectedTracks.filter((track) => !existing.has(track.bvid) && !downloading.has(track.bvid))
        const skipped = selectedTracks.length - pending.length
        if (pending.length === 0) {
          showToast('选中的歌曲都已经下载过了')
          return
        }
        setBatchDownloading(true)
        const created = []
        let failed = 0
        try {
          for (const target of pending) {
            if (!alive.current) break
            try {
              const result = await request('/download/task', {
                method: 'POST',
                body: { bvid: target.bvid, title: target.title, cid: target.cid, author: target.author },
              })
              if (result.task) {
                created.push(result.task)
                setTasks((previous) => [result.task, ...previous.filter((task) => task.id !== result.task.id)])
              }
            } catch {
              failed += 1
            }
          }
          if (!alive.current) return
          if (created.length > 0) {
            setDownloadOpen(true)
            setQueueOpen(false)
          }
          clearBatch()
          const parts = [`已加入下载列表 ${created.length} 首`]
          if (skipped > 0) parts.push(`跳过已下载 ${skipped} 首`)
          if (failed > 0) parts.push(`${failed} 首失败`)
          showToast(parts.join('，'))
        } finally {
          if (alive.current) setBatchDownloading(false)
        }
      }, [selectedTracks, media.downloads, downloading, batchDownloading, clearBatch, showToast])

      const batchFavorite = useCallback(async () => {
        if (selectedTracks.length === 0) return
        try {
          const result = await request('/library/favorites/batch', {
            method: 'POST', body: { tracks: selectedTracks, favorite: true },
          })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            favorites: Array.isArray(result.favorites) ? result.favorites : previous.favorites,
          }))
          showToast(`已收藏 ${selectedTracks.length} 首`)
          clearBatch()
        } catch (error) {
          showToast(error.message)
        }
      }, [selectedTracks, showToast, clearBatch])

      const openBatchAdd = useCallback(() => {
        if (selectedTracks.length === 0) return
        setBatchAddName('')
        setBatchAdd(selectedTracks)
      }, [selectedTracks])

      const batchAddToPlaylist = useCallback(async (playlist) => {
        if (batchAdd === null || batchAdd.length === 0) return
        try {
          const result = await request('/library/playlists/add', {
            method: 'POST', body: { id: playlist.id, tracks: batchAdd },
          })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            playlists: previous.playlists.map((entry) => (entry.id === result.playlist.id ? result.playlist : entry)),
          }))
          showToast(`已加入《${result.playlist.name}》 ${batchAdd.length} 首`)
          setBatchAdd(null)
          clearBatch()
        } catch (error) {
          showToast(error.message)
        }
      }, [batchAdd, showToast, clearBatch])

      const createAndAddBatch = useCallback(async () => {
        const name = batchAddName.trim()
        if (name === '') {
          showToast('先给歌单起个名字')
          return
        }
        if (batchAdd === null || batchAdd.length === 0) return
        try {
          const created = await request('/library/playlists', { method: 'POST', body: { name } })
          const result = await request('/library/playlists/add', {
            method: 'POST', body: { id: created.playlist.id, tracks: batchAdd },
          })
          if (!alive.current) return
          setLibrary((previous) => ({
            ...previous,
            playlists: [result.playlist, ...previous.playlists.filter((entry) => entry.id !== result.playlist.id)],
          }))
          showToast(`已新建《${result.playlist.name}》并加入 ${batchAdd.length} 首`)
          setBatchAdd(null)
          clearBatch()
        } catch (error) {
          showToast(error.message)
        }
      }, [batchAdd, batchAddName, showToast, clearBatch])

      const askBatchDelete = useCallback(() => {
        if (selectedTracks.length === 0 || batchContext === null) return
        const count = selectedTracks.length
        const fromFavorites = batchContext === 'mine'
        const playlistId = fromFavorites ? null : batchContext.slice('playlist:'.length)
        setModal({
          title: fromFavorites ? '取消收藏' : '移出歌单',
          text: fromFavorites
            ? `将从“我收藏的”里移除选中的 ${count} 首。B站上的视频和收藏夹不受影响。`
            : `将从当前歌单里移除选中的 ${count} 首。B站上的视频不受影响。`,
          confirm: fromFavorites ? '取消收藏' : '移出',
          danger: true,
          run: async () => {
            try {
              if (fromFavorites) {
                const result = await request('/library/favorites/batch', {
                  method: 'POST', body: { tracks: selectedTracks, favorite: false },
                })
                if (!alive.current) return
                setLibrary((previous) => ({
                  ...previous,
                  favorites: Array.isArray(result.favorites) ? result.favorites : previous.favorites,
                }))
                showToast(`已取消收藏 ${count} 首`)
              } else {
                const result = await request('/library/playlists/remove', {
                  method: 'POST', body: { id: playlistId, bvids: selectedTracks.map((item) => item.bvid) },
                })
                if (!alive.current) return
                setLibrary((previous) => ({
                  ...previous,
                  playlists: previous.playlists.map((entry) => (entry.id === result.playlist.id ? result.playlist : entry)),
                }))
                showToast(`已移出 ${count} 首`)
              }
              setModal(null)
              clearBatch()
            } catch (error) {
              showToast(error.message)
            }
          },
        })
      }, [batchContext, selectedTracks, showToast, clearBatch])

      const askCreatePlaylist = useCallback(() => {
        setPrompt({
          title: '新建歌单',
          text: '把喜欢的歌分门别类放好，之后可以随时调整顺序。',
          value: '',
          placeholder: '比如：通勤、睡前、循环',
          confirm: '创建',
          run: async (value) => {
            const playlist = await createPlaylist(value, null)
            setPrompt(null)
            setMineView(playlist.id)
            showToast(`已创建《${playlist.name}》`)
          },
        })
      }, [createPlaylist, showToast])

      const askRenamePlaylist = useCallback((playlist) => {
        setPrompt({
          title: '重命名歌单',
          text: '歌单名最多 40 个字。',
          value: playlist.name,
          placeholder: '歌单名称',
          confirm: '保存',
          run: async (value) => {
            const result = await request('/library/playlists/rename', { method: 'POST', body: { id: playlist.id, name: value } })
            if (!alive.current) return
            setLibrary((previous) => ({
              ...previous,
              playlists: previous.playlists.map((entry) => (entry.id === result.playlist.id ? result.playlist : entry)),
            }))
            setPrompt(null)
            showToast('已重命名')
          },
        })
      }, [showToast])

      const askDeletePlaylist = useCallback((playlist) => {
        setModal({
          title: '删除歌单',
          text: `《${playlist.name}》里的 ${playlist.tracks.length} 首歌会从歌单移除，B站上的视频不受影响。`,
          confirm: '删除', danger: true,
          run: async () => {
            try {
              await request('/library/playlists/delete', { method: 'POST', body: { id: playlist.id } })
              if (!alive.current) return
              setLibrary((previous) => ({ ...previous, playlists: previous.playlists.filter((entry) => entry.id !== playlist.id) }))
              if (mineView === playlist.id) setMineView(null)
              setModal(null)
              showToast('已删除歌单')
            } catch (error) {
              showToast(error.message)
            }
          },
        })
      }, [mineView, showToast])

      const submitPrompt = useCallback(async () => {
        if (prompt === null) return
        const value = prompt.value.trim()
        if (value === '') {
          showToast('名字不能为空')
          return
        }
        try {
          await prompt.run(value)
        } catch (error) {
          showToast(error.message)
        }
      }, [prompt, showToast])

      const refreshCurrent = useCallback(() => {
        if (downloadOpen) {
          loadMedia()
          loadDownloadTasks()
          return
        }
        if (tab === 'following') {
          if (upView !== null) loadUp(upView.mid, 1, false)
          else loadFollowing(1, false)
        } else if (tab === 'favorites') {
          if (favView !== null) loadFavItems(favView.id, 1, false)
          else loadFolders()
        } else if (tab === 'search') {
          if (discover.keyword !== '') runSearch(discover.keyword, 1, false)
          else loadHot()
        } else if (tab === 'lyrics') {
          if (track !== null) lyricsCache.current.delete(track.bvid)
          loadLyrics(track)
        } else if (tab === 'mine') {
          loadLibrary()
        }
      }, [tab, upView, favView, discover.keyword, track, downloadOpen, loadMedia, loadDownloadTasks, loadFollowing, loadUp, loadFolders, loadFavItems, runSearch, loadHot, loadLibrary, loadLyrics])

      const logout = useCallback(async () => {
        setModal(null)
        try {
          await request('/logout', { method: 'POST', body: {} })
        } catch {
          // Local state is cleared regardless.
        }
        player.clear()
        setMe(null)
        setFollowing(EMPTY.following)
        setFolders(EMPTY.favorites)
        setUpView(null)
        setFavView(null)
        setMineView(null)
        setLyrics(EMPTY.lyrics)
        lyricsCache.current.clear()
        setAddTarget(null)
        setAddName('')
        setPrompt(null)
        setQr(null)
        setQrState('loading')
      }, [])

      const visibleFollowing = following.items.filter((user) => {
        const needle = query.trim().toLowerCase()
        return needle === '' || user.uname.toLowerCase().includes(needle) || (user.sign ?? '').toLowerCase().includes(needle)
      })

      const upcoming = snapshot.queue.slice(snapshot.index + 1)
      const favoriteSet = new Set(library.favorites.map((entry) => entry.bvid))
      const downloadedSet = new Set(media.downloads.map((entry) => entry.bvid))
      const downloadProps = (target) => ({
        downloaded: downloadedSet.has(target.bvid),
        downloading: downloading.has(target.bvid),
        onDownload: downloadTrack,
      })

      const queuePanel = h('div', { className: 'bm-queue-panel' },
        snapshot.queue.length === 0 ? h(Empty, {
          icon: 'queue', title: '队列还是空的', note: '从关注、收藏或发现里点一首开始播放',
        }) : null,
        track !== null ? h('div', { className: 'bm-now' },
          h('div', { className: 'bm-now-label' }, h('span', { className: 'bm-dot-live' }), '正在播放'),
          h('div', { className: 'bm-now-card' },
            h(Cover, { track, size: 48 }),
            h('div', { className: 'bm-now-main' },
              h('div', { className: 'bm-now-title' }, track.title),
              h('div', { className: 'bm-now-author' }, track.author || 'B站')),
            h('button', { className: 'bm-icon-btn', type: 'button', title: '移出队列', onClick: () => player.removeAt(snapshot.index) }, h(Icon, { name: 'trash', size: 15 })))) : null,
        upcoming.length > 0 ? h('div', { className: 'bm-queue-head' }, h('span', null, `接下来 ${upcoming.length} 首`)) : null,
        h('div', { className: 'bm-list bm-queue' }, upcoming.map((item, offset) => {
          const absoluteIndex = snapshot.index + 1 + offset
          return h('div', {
            className: 'bm-queue-row', key: `${item.bvid}:${absoluteIndex}`, draggable: true,
            onDragStart: (event) => {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', String(absoluteIndex))
              event.currentTarget.classList.add('is-dragging')
            },
            onDragEnd: (event) => { event.currentTarget.classList.remove('is-dragging') },
            onDragOver: (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move' },
            onDrop: (event) => {
              event.preventDefault()
              const from = Number(event.dataTransfer.getData('text/plain'))
              if (Number.isFinite(from)) player.move(from, absoluteIndex)
            },
          },
          h('span', { className: 'bm-grip', 'aria-hidden': true }, '⋮⋮'),
          h('div', { className: 'bm-queue-main', role: 'button', tabIndex: 0, onClick: () => { player.index = absoluteIndex; player.load() } },
            h('div', { className: 'bm-queue-title' }, item.title),
            h('div', { className: 'bm-queue-meta' }, `${item.author || 'B站'}${item.duration ? ` · ${item.duration}` : ''}`)),
          h('button', { className: 'bm-icon-btn', type: 'button', title: '移出队列', onClick: () => player.removeAt(absoluteIndex) }, h(Icon, { name: 'close', size: 13 })))
        })))

      let view = null
      if (upView !== null) {
          const tracks = up.items.filter(playableVideo).map((video) => fromVideo(video, upView.uname))
          view = h('div', { className: 'bm-section' },
            h('div', { className: 'bm-detail-head' },
              h('button', { className: 'bm-icon-btn', type: 'button', title: '返回', onClick: () => setUpView(null) }, h(Icon, { name: 'back', size: 17 })),
              h(Avatar, { user: upView, size: 28 }),
              h('div', { className: 'bm-detail-name' },
                h('div', { className: 'bm-detail-title' }, upView.uname),
                h('div', { className: 'bm-detail-sub' }, `${upView.mid}${upView.sign ? ` · ${upView.sign}` : ''}`))),
            h('div', { className: 'bm-toolbar' },
              h(PlayAll, { loading: allBusy === 'up', disabled: allBusy !== '', onClick: playAllUp }),
              h('button', { className: 'bm-icon-btn', type: 'button', title: '刷新', onClick: () => loadUp(upView.mid, 1, false) }, h(Icon, { name: 'refresh', size: 15 })),
              h('span', { className: 'bm-count' }, `${up.items.length} 个视频`)),
            h(ErrorBanner, { message: up.error, onRetry: () => loadUp(upView.mid, 1, false) }),
            up.loading && up.items.length === 0 ? h(Skeleton, { rows: 6 }) : null,
            !up.loading && up.items.length === 0 && !up.error ? h(Empty, { title: '这个 UP 还没有投稿', note: '换个 UP 试试' }) : null,
            h('div', { className: 'bm-list' }, up.items.filter(playableVideo).map((video, index) => h(TrackRow, {
              key: video.bvid, track: tracks[index], index,
              ...batchProps(video),
              ...downloadProps(video),
              active: track?.bvid === video.bvid, playing: snapshot.playing,
              onPlay: () => playList(tracks, index), onAdd: openAddDialog,
              favorite: favoriteSet.has(video.bvid), onFavorite: toggleFavorite,
            }))),
            up.more ? h('button', { className: 'bm-loadmore', type: 'button', disabled: up.loading, onClick: () => loadUp(upView.mid, up.page + 1, true) }, up.loading ? '加载中…' : '加载更多') : null)
        } else if (tab === 'lyrics') {
          if (track === null) {
            view = h('div', { className: 'bm-section' },
              h(Empty, { title: '还没有播放歌曲', note: '从关注、收藏或发现里点一首，歌词会跟着播放滚动' }))
          } else if (lyrics.loading) {
            view = h('div', { className: 'bm-section' },
              h('div', { className: 'bm-lyrics-head' },
                h(Cover, { track, size: 44 }),
                h('div', { className: 'bm-lyrics-meta' },
                  h('div', { className: 'bm-lyrics-title' }, track.title),
                  h('div', { className: 'bm-lyrics-sub' }, '正在读取字幕…'))),
              h(Skeleton, { rows: 8 }))
          } else if (lyrics.error !== '') {
            view = h('div', { className: 'bm-section' },
              h(ErrorBanner, { message: lyrics.error, onRetry: () => { lyricsCache.current.delete(track.bvid); loadLyrics(track) } }))
          } else if (lyrics.items.length === 0) {
            view = h('div', { className: 'bm-section' },
              h(Empty, {
                icon: 'music',
                title: lyrics.bvid === track.bvid ? '这首歌没有字幕' : '还没有歌词',
                note: lyrics.message || 'B站没有给这个视频提供字幕，换一首带字幕的歌试试',
              }))
          } else {
            view = h('div', { className: 'bm-section bm-lyrics-section' },
              h('div', { className: 'bm-lyrics-head' },
                h(Cover, { track, size: 44 }),
                h('div', { className: 'bm-lyrics-meta' },
                  h('div', { className: 'bm-lyrics-title' }, track.title),
                  h('div', { className: 'bm-lyrics-sub' }, `${track.author || 'B站'}${lyrics.language ? ` · ${lyrics.language}` : ''} · 点击歌词可以跳转`))),
              h(LyricsList, { items: lyrics.items }),
              h('div', { className: 'bm-lyrics-tip' }, `共 ${lyrics.items.length} 行字幕 · 自动跟随播放`))
          }
        } else if (tab === 'mine') {
          const playlist = mineView === null ? null : library.playlists.find((entry) => entry.id === mineView)
          if (mineView !== null && playlist === undefined) {
            view = h('div', { className: 'bm-section' },
              h('div', { className: 'bm-detail-head' },
                h('button', { className: 'bm-icon-btn', type: 'button', title: '返回', onClick: () => setMineView(null) }, h(Icon, { name: 'back', size: 17 })),
                h('div', { className: 'bm-detail-name' }, h('div', { className: 'bm-detail-title' }, '这个歌单不在了'))),
              h(Empty, { icon: 'queue', title: '歌单已被删除', note: '返回「我的」看看别的歌单' }))
          } else if (playlist !== null) {
            const tracks = playlist.tracks
            view = h('div', { className: 'bm-section' },
              h('div', { className: 'bm-detail-head' },
                h('button', { className: 'bm-icon-btn', type: 'button', title: '返回', onClick: () => setMineView(null) }, h(Icon, { name: 'back', size: 17 })),
                h(Cover, { track: tracks[0] ?? {}, size: 30 }),
                h('div', { className: 'bm-detail-name' },
                  h('div', { className: 'bm-detail-title' }, playlist.name),
                  h('div', { className: 'bm-detail-sub' }, `${tracks.length} 首 · 可以拖动歌曲调整顺序`))),
              h('div', { className: 'bm-toolbar' },
                tracks.length > 0 ? h(PlayAll, { onClick: () => playList(tracks, 0) }) : null,
                h('button', { className: 'bm-link', type: 'button', onClick: () => askRenamePlaylist(playlist) }, '改名'),
                h('button', { className: 'bm-link danger', type: 'button', onClick: () => askDeletePlaylist(playlist) }, '删除'),
                h('span', { className: 'bm-count' }, `${tracks.length} 首`)),
              h(ErrorBanner, { message: library.error, onRetry: loadLibrary }),
              tracks.length === 0 ? h(Empty, {
                icon: 'queue', title: '歌单还是空的',
                note: '在关注、收藏或发现里，点歌曲右边的 + 就能加进来',
              }) : null,
              h('div', { className: 'bm-list' }, tracks.map((item, index) => h(TrackRow, {
                key: item.bvid, track: item, index,
                ...batchProps(item),
              ...downloadProps(item),
                active: track?.bvid === item.bvid, playing: snapshot.playing,
                onPlay: () => playList(tracks, index), onAdd: openAddDialog,
                favorite: favoriteSet.has(item.bvid), onFavorite: toggleFavorite,
                onRemove: (entry) => removeFromPlaylist(playlist, entry),
                drag: {
                  draggable: true,
                  onDragStart: (event) => {
                    setDragging({ playlistId: playlist.id, index })
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', String(index))
                    event.currentTarget.classList.add('is-dragging')
                  },
                  onDragEnd: (event) => {
                    setDragging(null)
                    event.currentTarget.classList.remove('is-dragging')
                  },
                  onDragOver: (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move' },
                  onDrop: (event) => {
                    event.preventDefault()
                    if (dragging !== null && dragging.playlistId === playlist.id) movePlaylistTrack(playlist, dragging.index, index)
                  },
                },
              }))),
              h('div', { className: 'bm-mine-tip' }, '拖动歌曲可以调整播放顺序'))
          } else {
            const favorites = library.favorites
            const playlists = library.playlists
            view = h('div', { className: 'bm-section' },
              h(ErrorBanner, { message: library.error, onRetry: loadLibrary }),
              library.loading && favorites.length === 0 && playlists.length === 0 ? h(Skeleton, { rows: 4 }) : null,
              h('div', { className: 'bm-mine-head' },
                h('span', null, '我收藏的'), h('span', { className: 'bm-count' }, `${favorites.length} 首`)),
              favorites.length === 0 ? h('div', { className: 'bm-mine-empty' }, '还没有收藏。点歌曲右边的 ♡，它就会出现在这里。') : null,
              favorites.length > 0 ? h('div', { className: 'bm-toolbar' },
                h(PlayAll, { onClick: () => playList(favorites, 0) }),
                h('span', { className: 'bm-count' }, '播放我收藏的全部')) : null,
              favorites.length > 0 ? h('div', { className: 'bm-list' }, favorites.map((item, index) => h(TrackRow, {
                key: item.bvid, track: item, index,
                ...batchProps(item),
              ...downloadProps(item),
                active: track?.bvid === item.bvid, playing: snapshot.playing,
                onPlay: () => playList(favorites, index), onAdd: openAddDialog,
                favorite: true, onFavorite: toggleFavorite,
              }))) : null,
              h('div', { className: 'bm-mine-head' },
                h('span', null, '我的歌单'), 
                h('button', { className: 'bm-link', type: 'button', onClick: askCreatePlaylist }, '+ 新建歌单')),
              playlists.length === 0 ? h('div', { className: 'bm-mine-empty' }, '还没有歌单。新建一个，把喜欢的歌按心情或场景分开。') : null,
              h('div', { className: 'bm-folders' }, playlists.map((entry) => h('div', {
                className: 'bm-folder', key: entry.id, role: 'button', tabIndex: 0,
                onClick: () => setMineView(entry.id),
                onKeyDown: (event) => { if (event.key === 'Enter') setMineView(entry.id) },
              },
              h('div', { className: 'bm-playlist-icon' }, h(Icon, { name: 'queue', size: 17 })),
              h('div', { className: 'bm-folder-main' },
                h('div', { className: 'bm-folder-title' }, entry.name),
                h('div', { className: 'bm-folder-meta' }, `${entry.tracks.length} 首`)),
              entry.tracks.length > 0 ? h('button', {
                className: 'bm-icon-btn', type: 'button', title: '播放这个歌单',
                onClick: (event) => { event.stopPropagation(); playList(entry.tracks, 0) },
              }, h(Icon, { name: 'play', size: 14 })) : null,
              h(Icon, { name: 'chevron', size: 14 })))))
          }
        } else if (tab === 'following') {
          view = h('div', { className: 'bm-section' },
            h('div', { className: 'bm-search' },
              h(Icon, { name: 'search', size: 14 }),
              h('input', {
                value: query, placeholder: '搜索关注的人', type: 'search',
                onChange: (event) => setQuery(event.target.value),
              })),
            h(ErrorBanner, { message: following.error, onRetry: () => loadFollowing(1, false) }),
            following.loading && following.items.length === 0 ? h(Skeleton, { rows: 7 }) : null,
            !following.loading && visibleFollowing.length === 0 ? h(Empty, {
              icon: 'user',
              title: query.trim() === '' ? '还没有关注任何 UP' : '没有匹配的 UP',
              note: query.trim() === '' ? '去 B站关注几个喜欢的 UP 吧' : '换个关键词试试',
            }) : null,
            h('div', { className: 'bm-people' }, visibleFollowing.map((user) => h('div', {
              className: 'bm-person', key: user.mid, role: 'button', tabIndex: 0,
              onClick: () => openUp(user),
              onKeyDown: (event) => {
                if (event.key === 'Enter') openUp(user)
              },
            },
            h(Avatar, { user, size: 34 }),
            h('div', { className: 'bm-person-main' },
              h('div', { className: 'bm-person-name' }, user.uname),
              h('div', { className: 'bm-person-sign' }, user.sign || '这个人很神秘，什么都没有写')),
            h(Icon, { name: 'chevron', size: 14 })))),
            following.more ? h('button', {
              className: 'bm-loadmore', type: 'button', disabled: following.loading,
              onClick: () => loadFollowing(following.page + 1, true),
            }, following.loading ? '加载中…' : '加载更多') : null)
      } else if (tab === 'favorites') {
        if (favView !== null) {
          const tracks = favItems.items.filter(playableVideo).map((video) => fromVideo(video, video.author))
          view = h('div', { className: 'bm-section' },
            h('div', { className: 'bm-detail-head' },
              h('button', { className: 'bm-icon-btn', type: 'button', title: '返回', onClick: () => setFavView(null) }, h(Icon, { name: 'back', size: 17 })),
              h(Cover, { track: { cover: image(favView.cover) }, size: 30 }),
              h('div', { className: 'bm-detail-name' },
                h('div', { className: 'bm-detail-title' }, favView.title),
                h('div', { className: 'bm-detail-sub' }, `${favView.count} 个内容`))),
            h('div', { className: 'bm-toolbar' },
              h(PlayAll, { loading: allBusy === 'fav', disabled: allBusy !== '', onClick: playAllFav }),
              h('button', { className: 'bm-icon-btn', type: 'button', title: '刷新', onClick: () => loadFavItems(favView.id, 1, false) }, h(Icon, { name: 'refresh', size: 15 })),
              h('span', { className: 'bm-count' }, `${favItems.items.length} 个视频`)),
            h(ErrorBanner, { message: favItems.error, onRetry: () => loadFavItems(favView.id, 1, false) }),
            favItems.loading && favItems.items.length === 0 ? h(Skeleton, { rows: 6 }) : null,
            !favItems.loading && favItems.items.length === 0 && !favItems.error ? h(Empty, { title: '这个收藏夹还没有视频' }) : null,
            h('div', { className: 'bm-list' }, favItems.items.filter(playableVideo).map((video, index) => h(TrackRow, {
              key: `${video.bvid}:${index}`, track: tracks[index], index,
              ...batchProps(tracks[index]),
              ...downloadProps(tracks[index]),
              active: track?.bvid === video.bvid, playing: snapshot.playing,
              onPlay: () => playList(tracks, index), onAdd: openAddDialog,
              favorite: favoriteSet.has(video.bvid), onFavorite: toggleFavorite,
              onAuthor: openAuthor,
            }))),
            favItems.more ? h('button', { className: 'bm-loadmore', type: 'button', disabled: favItems.loading, onClick: () => loadFavItems(favView.id, favItems.page + 1, true) }, favItems.loading ? '加载中…' : '加载更多') : null)
        } else {
          view = h('div', { className: 'bm-section' },
            h(ErrorBanner, { message: folders.error, onRetry: loadFolders }),
            folders.loading && folders.items.length === 0 ? h(Skeleton, { rows: 4 }) : null,
            !folders.loading && folders.items.length === 0 && !folders.error ? h(Empty, {
              title: '还没有收藏夹', note: '在 B站收藏几个视频吧',
            }) : null,
            h('div', { className: 'bm-folders' }, folders.items.map((folder) => h('div', {
              className: 'bm-folder', key: folder.id, role: 'button', tabIndex: 0,
              onClick: () => openFolder(folder),
              onKeyDown: (event) => {
                if (event.key === 'Enter') openFolder(folder)
              },
            },
            h(Cover, { track: { cover: image(folder.cover) }, size: 46 }),
            h('div', { className: 'bm-folder-main' },
              h('div', { className: 'bm-folder-title' }, folder.title),
              h('div', { className: 'bm-folder-meta' }, `${folder.count} 个内容`)),
            h(Icon, { name: 'chevron', size: 14 })))))
        }
      } else if (tab === 'search') {
        const isSearch = discover.keyword !== ''
        const source = isSearch ? discover.items : discover.hot
        const loading = isSearch ? discover.loading : discover.hotLoading
        const error = isSearch ? discover.error : discover.hotError
        const tracks = source.filter(playableVideo).map((video) => fromVideo(video, video.author))
        view = h('div', { className: 'bm-section bm-discover' },
          h('form', {
            className: 'bm-search bm-search-big',
            onSubmit: (event) => { event.preventDefault(); runSearch(discover.input, 1, false) },
          },
          h(Icon, { name: 'search', size: 15 }),
          h('input', {
            value: discover.input, type: 'search',
            placeholder: '搜索 B站视频或 UP，比如「周杰伦 现场」',
            onChange: (event) => setDiscover((previous) => ({ ...previous, input: event.target.value })),
          }),
          h('button', { className: 'bm-btn small', type: 'submit' }, '搜索')),
          h('div', { className: 'bm-discover-head' },
            h('span', null, isSearch ? `“${discover.keyword}” 的视频` : '热门视频'),
            isSearch
              ? h('button', { className: 'bm-link', type: 'button', onClick: () => setDiscover((previous) => ({ ...previous, keyword: '', items: [], page: 1, error: '' })) }, '回到热门')
              : h('button', { className: 'bm-link', type: 'button', onClick: () => loadHot() }, '刷新')),
          h(ErrorBanner, { message: error, onRetry: () => { if (isSearch) runSearch(discover.keyword, 1, false); else loadHot() } }),
          loading && source.length === 0 ? h(Skeleton, { rows: 7 }) : null,
          !loading && source.length === 0 && error === '' ? h(Empty, {
            icon: 'search',
            title: isSearch ? '没有搜到相关视频' : '热门视频暂时没有加载出来',
            note: isSearch ? '换个关键词，或者直接搜索 UP 主名字' : '稍后点右上角刷新试试',
          }) : null,
          h('div', { className: 'bm-list' }, source.filter(playableVideo).map((video, index) => h(TrackRow, {
            key: `${video.bvid}:${index}`, track: tracks[index], index,
            ...batchProps(tracks[index]),
              ...downloadProps(tracks[index]),
            active: track?.bvid === video.bvid, playing: snapshot.playing,
            onPlay: () => playList(tracks, index), onAdd: openAddDialog,
            favorite: favoriteSet.has(video.bvid), onFavorite: toggleFavorite,
            onAuthor: openAuthor,
          }))),
          isSearch && discover.more ? h('button', {
            className: 'bm-loadmore', type: 'button', disabled: discover.loading,
            onClick: () => runSearch(discover.keyword, discover.page + 1, true),
          }, discover.loading ? '加载中…' : '加载更多') : null)
      }

      const header = me !== null ? h('div', { className: 'bm-header' },
        h('div', { className: 'bm-brand' }, h(Logo, { size: 22 }), h('span', null, 'B站音乐'),
          h('span', { className: 'bm-ver', title: '客户端版本' }, `v${CLIENT_VERSION}`)),
        h('div', { className: 'bm-header-actions' },
          h('button', {
            className: `bm-icon-btn bm-dl-toggle${(activeTaskCount > 0 || downloadOpen) ? ' is-active' : ''}`,
            type: 'button',
            title: activeTaskCount > 0 ? `下载列表（${activeTaskCount} 个进行中）` : (downloadOpen ? '返回歌曲' : '下载列表'),
            onClick: () => {
              const next = !downloadOpen
              setDownloadOpen(next)
              setQueueOpen(false)
              if (next) { setSelectMode(false); setBatchAdd(null); setBatchAddName('') }
            },
          }, h(Icon, { name: 'download', size: 15 }),
          activeTaskCount > 0 ? h('span', { className: 'bm-icon-badge' }, activeTaskCount > 9 ? '9+' : String(activeTaskCount)) : null),
          batchContext !== null && !selectMode ? h('button', {
            className: 'bm-icon-btn bm-batch-toggle', type: 'button', title: '批量选择歌曲',
            onClick: toggleSelectMode,
          }, h(Icon, { name: 'check', size: 14 }), h('span', null, '批量')) : null,
          h('button', {
            className: `bm-icon-btn bm-theme-btn${appearanceOpen ? ' is-active' : ''}`,
            type: 'button', title: '外观', onClick: () => setAppearanceOpen((previous) => !previous),
          }, h(Icon, { name: 'glass', size: 15 })),
          h('button', { className: 'bm-icon-btn', type: 'button', title: '刷新', onClick: refreshCurrent, disabled: authLoading }, h(Icon, { name: 'refresh', size: 15 })),
          h('button', {
            className: 'bm-user', type: 'button', title: '账号',
            onClick: () => setModal({
              title: me.uname,
              text: `UID ${me.mid}${expiryText(me.expiresAt) ? ` · 登录有效期到 ${expiryText(me.expiresAt)}` : ''}。登录已保存在本机，重启后会自动恢复；退出会同时退出 bilibili.com 网页端。`,
              confirm: '退出登录', danger: true, run: logout,
            }),
          }, h(Avatar, { user: me, size: 22 })),
          appearanceOpen ? h(AppearancePanel, {
            value: appearance, onChange: updateAppearance,
            onClose: () => setAppearanceOpen(false),
          }) : null)) : null

      const tabs = me !== null ? h('div', { className: 'bm-tabs', role: 'tablist' },
        TABS.map((item) => h('button', {
          key: item.id, type: 'button', role: 'tab', 'aria-selected': tab === item.id,
          className: `bm-tab${tab === item.id ? ' is-active' : ''}`,
          onClick: () => {
            setTab(item.id)
            setQueueOpen(false)
            setDownloadOpen(false)
            setUpView(null)
            setFavView(null)
            setMineView(null)
          },
        }, item.label))) : null

      const playerBar = me !== null ? h(PlayerBar, {
        snapshot,
        track,
        queueOpen,
        onToggleQueue: () => setQueueOpen((open) => !open),
        onCycleMode: () => showToast(`播放模式：${MODE_LABELS[player.cycleMode()]}`),
      }) : null

      const drawer = me !== null ? h('aside', {
        className: `bm-drawer${queueOpen ? ' is-open' : ''}`,
        'aria-hidden': !queueOpen, role: 'dialog', 'aria-label': '播放队列',
      },
      h('div', { className: 'bm-drawer-head' },
        h('div', { className: 'bm-drawer-title' },
          h(Icon, { name: 'queue', size: 15 }),
          h('span', null, '播放队列'),
          h('span', { className: 'bm-count' }, `${snapshot.queue.length} 首`)),
        h('div', { className: 'bm-drawer-actions' },
          snapshot.queue.length > 0 ? h('button', {
            className: 'bm-link', type: 'button',
            onClick: () => setModal({
              title: '清空队列',
              text: '只停止播放并清空列表，不会影响 B站收藏。',
              confirm: '清空', danger: true,
              run: () => { player.clear(); setModal(null) },
            }),
          }, '清空') : null,
          h('button', { className: 'bm-icon-btn', type: 'button', title: '收起队列', onClick: () => setQueueOpen(false) }, h(Icon, { name: 'close', size: 14 })))),
      h('div', { className: 'bm-drawer-body' }, queuePanel)) : null

      const downloadPage = me !== null ? h('div', { className: 'bm-section bm-download-page' },
        h('div', { className: 'bm-detail-head' },
          h('button', { className: 'bm-icon-btn', type: 'button', title: '返回', onClick: () => setDownloadOpen(false) }, h(Icon, { name: 'back', size: 17 })),
          h('div', { className: 'bm-detail-name' },
            h('div', { className: 'bm-detail-title' }, '下载列表'),
            h('div', { className: 'bm-detail-sub' },
              activeTaskCount > 0
                ? `${activeTaskCount} 个进行中 · 共 ${tasks.length} 个任务`
                : `${tasks.filter((task) => task.status === 'done').length} 首已下载 · 共 ${tasks.length} 个任务`)),
          h('button', { className: 'bm-link', type: 'button', onClick: loadDownloadTasks }, '刷新列表')),
        h('div', { className: 'bm-media-card bm-dl-media' },
          h('div', { className: 'bm-media-title' },
            h(Icon, { name: 'download', size: 15 }), h('span', null, '本地缓存与下载')),
          h('div', { className: 'bm-media-path', title: media.downloadPath || media.root || '' },
            media.loading ? '正在读取下载目录…' : (media.downloadPath || media.root || '下载目录')),
          h('div', { className: 'bm-media-stats' },
            `${(media.downloads ?? []).length} 首已下载 · 缓存 ${media.cache?.count ?? 0} 首 / ${sizeText(media.cache?.bytes ?? 0)}`),
          h('div', { className: 'bm-media-note' }, '缓存 1 天没再用会自动清掉；下载的文件会一直保留。'),
          media.error ? h('div', { className: 'bm-media-note bm-media-error' }, media.error) : null,
          h('div', { className: 'bm-media-actions' },
            h('button', { className: 'bm-btn small', type: 'button', onClick: openDownloads }, '打开下载文件夹'),
            h('button', {
              className: 'bm-link', type: 'button',
              disabled: (media.cache?.count ?? 0) === 0,
              onClick: clearCache,
            }, '清空缓存'),
            h('button', { className: 'bm-link', type: 'button', onClick: loadMedia }, '刷新'))),
        h('div', { className: 'bm-mine-head' },
          h('span', null, '下载任务'), h('span', { className: 'bm-count' }, `${tasks.length} 个`)),
        tasks.length === 0 ? h(Empty, {
          icon: 'download', title: '还没有下载任务',
          note: '在歌曲行尾点下载，或批量选择后点“下载”。',
        }) : null,
        tasks.length > 0 ? h('div', { className: 'bm-dl-list' }, tasks.map((task) => {
          const total = Number(task.total) || 0
          const received = Number(task.received) || 0
          const percent = task.status === 'done' || task.status === 'error'
            ? 100
            : (total > 0 ? Math.min(99, Math.max(2, Math.round((received / total) * 100))) : 2)
          const statusText = task.status === 'queued'
            ? '等待下载'
            : task.status === 'running'
              ? (total > 0 ? `${sizeText(received)} / ${sizeText(total)}` : `${sizeText(received)} 已接收`)
              : task.status === 'done'
                ? `已下载 · ${sizeText(total || received)}`
                : '下载失败'
          return h('div', { className: `bm-dl-item is-${task.status}`, key: task.id },
            h('div', { className: 'bm-dl-top' },
              h('div', { className: 'bm-dl-title', title: task.title }, task.title),
              h('span', { className: 'bm-dl-pct' }, task.status === 'running' && total > 0 ? `${Math.round((received / total) * 100)}%` : '')),
            h('div', { className: 'bm-dl-sub' }, task.author || '未知 UP 主'),
            h('div', { className: 'bm-dl-meter', role: 'progressbar', 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 },
              h('span', { style: { width: `${percent}%` } })),
            h('div', { className: 'bm-dl-stat' },
              task.status === 'error' ? h('span', { className: 'bm-dl-error', title: task.error }, `失败：${task.error || '未知错误'}`) : statusText))
        })) : null) : null

      const addDialog = addTarget !== null ? h('div', {
        className: 'bm-modal-backdrop', onClick: closeAddDialog,
      },
      h('div', { className: 'bm-modal bm-add-sheet', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'bm-modal-title' }, '加入播放列表'),
        h('div', { className: 'bm-modal-text bm-add-track', title: addTarget.title }, addTarget.title),
        h('button', {
          className: 'bm-add-option', type: 'button',
          onClick: () => { addTrack(addTarget); closeAddDialog() },
        },
        h(Icon, { name: 'queue', size: 14 }), h('span', null, '当前播放队列'),
        h('span', { className: 'bm-count' }, `${snapshot.queue.length} 首`)),
        h('div', { className: 'bm-add-label' }, '我的歌单'),
        library.playlists.length === 0 ? h('div', { className: 'bm-add-empty' }, '还没有歌单，下面新建一个。') : null,
        library.playlists.map((entry) => h('button', {
          className: 'bm-add-option', type: 'button', key: entry.id,
          onClick: () => addToPlaylist(entry, addTarget),
        },
        h(Icon, { name: 'music', size: 14 }),
        h('span', { className: 'bm-add-name' }, entry.name),
        h('span', { className: 'bm-count' }, `${entry.tracks.length} 首`))),
        h('div', { className: 'bm-add-create' },
          h('input', {
            value: addName, placeholder: '新建歌单名称', maxLength: 40,
            onChange: (event) => setAddName(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') createAndAdd() },
          }),
          h('button', { className: 'bm-btn small', type: 'button', onClick: createAndAdd }, '新建并加入')))) : null

      const promptDialog = prompt !== null ? h('div', {
        className: 'bm-modal-backdrop', onClick: () => setPrompt(null),
      },
      h('div', { className: 'bm-modal', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'bm-modal-title' }, prompt.title),
        prompt.text ? h('div', { className: 'bm-modal-text' }, prompt.text) : null,
        h('input', {
          className: 'bm-prompt-input', value: prompt.value, placeholder: prompt.placeholder, maxLength: 40,
          autoFocus: true,
          onChange: (event) => setPrompt((current) => (current === null ? current : { ...current, value: event.target.value })),
          onKeyDown: (event) => { if (event.key === 'Enter') submitPrompt() },
        }),
        h('div', { className: 'bm-modal-actions' },
          h('button', { className: 'bm-btn ghost', type: 'button', onClick: () => setPrompt(null) }, '取消'),
          h('button', {
            className: 'bm-btn', type: 'button', onClick: submitPrompt,
            disabled: prompt.value.trim() === '',
          }, prompt.confirm)))) : null

      const batchBar = selectMode && batchContext !== null ? h('div', { className: 'bm-batch-bar' },
        h('button', {
          className: 'bm-batch-all', type: 'button', disabled: batchDownloading,
          onClick: allSelected ? () => setSelected(new Set()) : selectAllBatch,
        }, allSelected ? '取消全选' : '全选'),
        h('span', { className: 'bm-batch-count', 'aria-live': 'polite' },
          selectedTracks.length > 0 ? `已选 ${selectedTracks.length} 首` : '点歌曲选择'),
        h('span', { className: 'bm-batch-spacer' }),
        canFavorite ? h('button', {
          className: 'bm-batch-btn', type: 'button', disabled: selectedTracks.length === 0 || batchDownloading,
          onClick: batchFavorite,
        }, h(Icon, { name: 'music', size: 13 }), '收藏') : null,
        h('button', {
          className: 'bm-batch-btn', type: 'button', disabled: selectedTracks.length === 0 || batchDownloading,
          onClick: openBatchAdd,
        }, h(Icon, { name: 'plus', size: 13 }), '加入歌单'),
        h('button', {
          className: 'bm-batch-btn', type: 'button',
          disabled: selectedTracks.length === 0 || batchDownloading,
          onClick: batchDownload,
          title: '把选中的歌曲加入下载列表',
        }, h(Icon, { name: 'download', size: 13 }), batchDownloading ? '加入中…' : '下载'),
        canDelete ? h('button', {
          className: 'bm-batch-btn is-danger', type: 'button', disabled: selectedTracks.length === 0 || batchDownloading,
          onClick: askBatchDelete,
        }, h(Icon, { name: 'close', size: 13 }), batchContext === 'mine' ? '取消收藏' : '移出') : null,
        h('button', { className: 'bm-batch-btn is-done', type: 'button', disabled: batchDownloading, onClick: clearBatch }, '完成')) : null

      const batchDialog = batchAdd !== null ? h('div', {
        className: 'bm-modal-backdrop', onClick: () => setBatchAdd(null),
      },
      h('div', { className: 'bm-modal bm-add-sheet', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'bm-modal-title' }, '批量加入播放列表'),
        h('div', { className: 'bm-modal-text' }, `已选 ${batchAdd.length} 首`),
        h('button', {
          className: 'bm-add-option', type: 'button',
          onClick: () => {
            player.add(batchAdd)
            setBatchAdd(null)
            clearBatch()
            showToast(`已加入播放队列 ${batchAdd.length} 首`)
          },
        },
        h(Icon, { name: 'queue', size: 14 }), h('span', null, '当前播放队列'),
        h('span', { className: 'bm-count' }, `${snapshot.queue.length} 首`)),
        h('div', { className: 'bm-add-label' }, '我的歌单'),
        library.playlists.length === 0 ? h('div', { className: 'bm-add-empty' }, '还没有歌单，下面新建一个。') : null,
        library.playlists.map((entry) => h('button', {
          className: 'bm-add-option', type: 'button', key: entry.id,
          onClick: () => batchAddToPlaylist(entry),
        },
        h(Icon, { name: 'music', size: 14 }),
        h('span', { className: 'bm-add-name' }, entry.name),
        h('span', { className: 'bm-count' }, `${entry.tracks.length} 首`))),
        h('div', { className: 'bm-add-create' },
          h('input', {
            value: batchAddName, placeholder: '新建歌单名称', maxLength: 40,
            onChange: (event) => setBatchAddName(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') createAndAddBatch() },
          }),
          h('button', { className: 'bm-btn small', type: 'button', onClick: createAndAddBatch }, '新建并加入')))) : null

      return h('div', {
        className: 'bm-root', 'data-tab': tabId ?? '', 'data-page': tabId ? 'sidebar' : 'page',
        'data-bg': appearance.mode, 'data-theme': theme,
        style: { '--bm-alpha': appearance.mode === 'clear' ? '0%' : `${appearance.opacity}%` },
      },
        h('style', null, STYLE),
        header,
        tabs,
        h('div', { className: 'bm-scroll' },
          batchBar,
          authLoading ? h('div', { className: 'bm-loading' }, h('span', { className: 'bm-spinner' }), '正在连接 B站…') : null,
          !authLoading && authError !== '' ? h('div', { className: 'bm-auth-error' },
            h('div', { className: 'bm-empty-icon' }, h(Icon, { name: 'music', size: 26 })),
            h('div', { className: 'bm-empty-title' }, '连不上音乐服务'),
            h('div', { className: 'bm-empty-note' }, authError),
            h('button', { className: 'bm-btn', type: 'button', onClick: loadMe }, '重试')) : null,
          !authLoading && authError === '' && me === null ? h(LoginCard, {
            qr, state: qrState, error: qrError,
            browserLogin,
            onBrowserLogin: startBrowserLogin,
            onRefresh: () => { setQrState('loading'); startQr() },
          }) : null,
          !authLoading && me !== null ? (downloadOpen ? downloadPage : view) : null),
        playerBar,
        drawer,
        toast !== '' ? h('div', { className: 'bm-toast' }, toast) : null,
        addDialog,
        batchDialog,
        promptDialog,
        modal !== null ? h('div', { className: 'bm-modal-backdrop', onClick: () => setModal(null) },
          h('div', { className: 'bm-modal', onClick: (event) => event.stopPropagation() },
            h('div', { className: 'bm-modal-title' }, modal.title),
            h('div', { className: 'bm-modal-text' }, modal.text),
            h('div', { className: 'bm-modal-actions' },
              h('button', { className: 'bm-btn ghost', type: 'button', onClick: () => setModal(null) }, '取消'),
              h('button', {
                className: `bm-btn${modal.danger ? ' danger' : ''}`, type: 'button',
                onClick: modal.run,
              }, modal.confirm)))) : null)
    }

    // ------------------------------------------------------------------ style

    const STYLE = `
      .bm-root {
        position: relative; width: 100%; height: 100%; display: flex; flex-direction: column;
        min-height: 0; overflow: hidden;
        color: var(--bm-text, #e8e9ee);
        background: transparent;
        font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
        --bm-pink: #fb7299; --bm-pink-soft: rgba(251,114,153,.15);
        --bm-text: var(--dsw-alias-label-primary, #e8e9ee);
        --bm-text-strong: var(--dsw-alias-label-primary, #fff);
        --bm-muted: var(--dsw-alias-label-tertiary, #8b8f9c);
        --bm-line: var(--dsw-alias-border-l2, rgba(255,255,255,.075));
        --bm-surface: var(--we-glass-color, var(--dsw-alias-bg-layer-1, #15161b));
        --bm-solid: var(--we-glass-color, #15161b);
        --bm-panel: var(--dsw-alias-bg-layer-1, #171920);
        --bm-soft: color-mix(in srgb, var(--bm-text) 5%, transparent);
        --bm-hover: color-mix(in srgb, var(--bm-text) 8%, transparent);
      }
      .bm-root[data-theme="dark"] { color-scheme: dark; }
      .bm-root[data-theme="light"] {
        color-scheme: light;
        --bm-text: var(--dsw-alias-label-primary, #24262c);
        --bm-text-strong: var(--dsw-alias-label-primary, #121319);
        --bm-muted: var(--dsw-alias-label-tertiary, #666b76);
        --bm-line: var(--dsw-alias-border-l2, rgba(0,0,0,.12));
        --bm-surface: var(--dsw-alias-bg-layer-1, #f2f4f7);
        --bm-solid: #f2f4f7;
        --bm-panel: var(--dsw-alias-bg-layer-1, #fff);
        --bm-soft: color-mix(in srgb, #000 4%, transparent);
        --bm-hover: color-mix(in srgb, #000 7%, transparent);
      }
      .bm-root[data-bg="glass"] {
        background: color-mix(in srgb, var(--bm-surface) var(--bm-alpha, 68%), transparent);
        -webkit-backdrop-filter: blur(18px) saturate(1.45);
        backdrop-filter: blur(18px) saturate(1.45);
      }
      .bm-root[data-bg="solid"] {
        background: color-mix(in srgb, var(--bm-solid) var(--bm-alpha, 96%), transparent);
      }
      .bm-root[data-bg="clear"] { background: transparent; }
      .bm-root[data-bg="clear"] .bm-player,
      .bm-root[data-bg="clear"] .bm-batch-bar { background: transparent; }
      .bm-root[data-page="page"] .bm-header { height: 52px; padding: 0 22px; }
      .bm-root[data-page="page"] .bm-tabs { padding: 0 22px; }
      .bm-root[data-page="page"] .bm-scroll { padding: 0 22px 12px; }
      .bm-root[data-page="page"] .bm-list { max-width: 980px; margin: 0 auto; }
      .bm-root[data-page="page"] .bm-login { max-width: 520px; margin: 40px auto 0; }
      .bm-root[data-page="page"] .bm-player { padding: 0 220px 9px 22px; }
      .bm-root * { box-sizing: border-box; }
      .bm-root button { font: inherit; color: inherit; }
      .bm-root ::-webkit-scrollbar { width: 6px; }
      .bm-root ::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--bm-text) 20%, transparent); border-radius: 6px; }
      .bm-root ::-webkit-scrollbar-track { background: transparent; }
      .bm-logo {
        display: grid; place-items: center; flex: 0 0 auto; color: #fff;
        background: linear-gradient(135deg, #ff9ab5, #fb7299 55%, #d94f7d);
        box-shadow: 0 2px 8px rgba(251,114,153,.28);
      }
      .bm-header { position: relative; height: 42px; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 10px 0 12px; border-bottom: 1px solid var(--bm-line); flex: 0 0 auto; }
      .bm-brand { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 13px; font-weight: 650; letter-spacing: .2px; }
      .bm-ver { color: var(--bm-muted); font-size: 9px; font-weight: 500; letter-spacing: 0; }
      .bm-header-actions { display: flex; align-items: center; gap: 4px; }
      .bm-theme-btn.is-active { color: var(--bm-pink); background: var(--bm-pink-soft); }
      .bm-theme-pop {
        position: absolute; top: 39px; right: 8px; z-index: 40; width: 258px; padding: 12px;
        border: 1px solid var(--bm-line); border-radius: 12px; color: var(--bm-text);
        background: color-mix(in srgb, var(--bm-panel) 92%, transparent);
        -webkit-backdrop-filter: blur(20px) saturate(1.5);
        backdrop-filter: blur(20px) saturate(1.5);
        box-shadow: 0 14px 40px rgba(0,0,0,.28);
      }
      .bm-theme-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 9px; font-size: 12px; font-weight: 650; }
      .bm-theme-head .bm-icon-btn { width: 22px; height: 22px; }
      .bm-theme-modes { display: grid; gap: 5px; }
      .bm-theme-mode {
        display: flex; flex-direction: column; align-items: flex-start; gap: 1px; width: 100%;
        padding: 7px 9px; border: 1px solid var(--bm-line); border-radius: 8px;
        background: var(--bm-soft); color: var(--bm-text); text-align: left; cursor: pointer;
      }
      .bm-theme-mode:hover { background: var(--bm-hover); }
      .bm-theme-mode.is-active { border-color: rgba(251,114,153,.55); background: var(--bm-pink-soft); color: var(--bm-text-strong); }
      .bm-theme-mode span { font-size: 11.5px; font-weight: 600; }
      .bm-theme-mode small { color: var(--bm-muted); font-size: 9.5px; }
      .bm-theme-opacity-head { display: flex; align-items: center; justify-content: space-between; margin-top: 11px; font-size: 10.5px; color: var(--bm-muted); }
      .bm-theme-opacity-head b { color: var(--bm-text); font-variant-numeric: tabular-nums; }
      .bm-theme-range { width: 100%; margin: 5px 0 0; accent-color: var(--bm-pink); cursor: pointer; }
      .bm-theme-range:disabled { opacity: .35; cursor: default; }
      .bm-theme-note { margin-top: 6px; color: var(--bm-muted); font-size: 9.5px; line-height: 1.5; }
      .bm-theme-reset {
        width: 100%; margin-top: 10px; height: 26px; border: 1px solid var(--bm-line); border-radius: 7px;
        background: transparent; color: var(--bm-muted); font: inherit; font-size: 10.5px; cursor: pointer;
      }
      .bm-theme-reset:hover { color: var(--bm-text); background: var(--bm-hover); }
      .bm-root[data-theme="light"] .bm-tab.is-active,
      .bm-root[data-theme="light"] .bm-track.is-active .bm-track-title,
      .bm-root[data-theme="light"] .bm-now-label,
      .bm-root[data-theme="light"] .bm-playlist-icon,
      .bm-root[data-theme="light"] .bm-batch-toggle { color: #c23b69; }
      .bm-root[data-theme="light"] .bm-cover { background: linear-gradient(135deg, #e3e7ef, #d4dae5); color: #7b8291; }
      .bm-root[data-theme="light"] .bm-cover-empty { background: #e7ebf2; }
      .bm-user { display: grid; place-items: center; padding: 1px; border: 1px solid transparent; border-radius: 50%; background: none; cursor: pointer; }
      .bm-user:hover { border-color: var(--bm-pink); }
      .bm-avatar { display: grid; place-items: center; flex: 0 0 auto; border-radius: 50%; overflow: hidden; background: var(--bm-soft); color: var(--bm-text); font-size: 11px; font-weight: 600; }
      .bm-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .bm-tabs { display: flex; gap: 2px; padding: 6px 8px; flex: 0 0 auto; border-bottom: 1px solid var(--bm-line); }
      .bm-tab { flex: 1; height: 28px; border: 0; border-radius: 7px; background: transparent; color: var(--bm-muted); font-size: 12.5px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px; }
      .bm-tab:hover { background: var(--bm-hover); color: var(--bm-text); }
      .bm-tab.is-active { background: var(--bm-pink-soft); color: #ff9cba; font-weight: 600; }
      .bm-tab-count, .bm-icon-badge { min-width: 15px; height: 15px; padding: 0 4px; border-radius: 8px; background: rgba(251,114,153,.9); color: #fff; font-size: 9.5px; line-height: 15px; text-align: center; font-weight: 600; }
      .bm-scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
      .bm-section { padding: 8px 8px 14px; }
      .bm-loading { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 42px 16px; color: var(--bm-muted); font-size: 12px; }
      .bm-spinner { width: 16px; height: 16px; border-radius: 50%; border: 2px solid var(--bm-line); border-top-color: var(--bm-pink); animation: bm-spin .8s linear infinite; display: inline-block; }
      @keyframes bm-spin { to { transform: rotate(360deg); } }
      .bm-icon-btn { position: relative; display: inline-grid; place-items: center; flex: 0 0 auto; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--bm-muted); cursor: pointer; }
      .bm-batch-toggle { display: inline-flex; align-items: center; gap: 4px; width: auto; padding: 0 8px; font-size: 11px; color: #ffb3c8; background: var(--bm-pink-soft); }
      .bm-batch-toggle:hover { background: rgba(251,114,153,.24); }
      .bm-icon-btn:hover { background: var(--bm-hover); color: var(--bm-text-strong); }
      .bm-icon-btn:disabled { opacity: .35; cursor: default; }
      .bm-icon-badge { position: absolute; top: -2px; right: -3px; }
      .bm-search { display: flex; align-items: center; gap: 7px; height: 30px; padding: 0 9px; margin-bottom: 8px; border: 1px solid var(--bm-line); border-radius: 8px; background: var(--bm-soft); color: var(--bm-muted); }
      .bm-search:focus-within { border-color: rgba(251,114,153,.5); background: var(--bm-hover); }
      .bm-search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--bm-text); font-size: 12px; }
      .bm-search input::placeholder { color: var(--bm-muted); }
      .bm-search-big { height: 36px; padding: 0 6px 0 11px; margin-bottom: 10px; }
      .bm-search-big input { font-size: 12.5px; }
      .bm-btn.small { height: 26px; padding: 0 11px; border-radius: 7px; font-size: 11.5px; flex: 0 0 auto; }
      .bm-discover-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 4px 4px 7px; font-size: 11px; color: var(--bm-muted); }
      .bm-author-link {
        max-width: 55%; padding: 0; border: 0; background: none; color: inherit;
        font: inherit; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .bm-author-link:hover { color: var(--bm-pink); text-decoration: underline; }
      .bm-people { display: flex; flex-direction: column; gap: 1px; }
      .bm-person { display: flex; align-items: center; gap: 9px; padding: 7px 6px; border-radius: 8px; cursor: pointer; min-width: 0; }
      .bm-person:hover { background: var(--bm-hover); }
      .bm-person-main { flex: 1; min-width: 0; }
      .bm-person-name { font-size: 12.5px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-person-sign { margin-top: 1px; font-size: 10.5px; color: var(--bm-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-track { display: flex; align-items: center; gap: 9px; padding: 6px; border-radius: 8px; cursor: pointer; min-width: 0; content-visibility: auto; contain-intrinsic-size: auto 52px; }
      .bm-track:hover { background: var(--bm-hover); }
      .bm-track.is-active { background: var(--bm-pink-soft); }
      .bm-track.is-selectable { padding-left: 7px; }
      .bm-track.is-selected { background: rgba(251,114,153,.11); box-shadow: inset 0 0 0 1px rgba(251,114,153,.35); }
      .bm-checkbox { width: 17px; height: 17px; flex: 0 0 auto; display: flex; align-items: center; justify-content: center; border: 1px solid var(--bm-muted); border-radius: 5px; color: #210b12; background: transparent; }
      .bm-checkbox.is-on { background: var(--bm-pink); border-color: var(--bm-pink); }
      .bm-batch-bar { position: sticky; top: 0; z-index: 6; display: flex; align-items: center; gap: 6px; margin: 0 0 4px; padding: 7px 4px; background: color-mix(in srgb, var(--bm-solid) 92%, transparent); -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); border-bottom: 1px solid var(--bm-line); overflow-x: auto; scrollbar-width: none; }
      .bm-batch-bar::-webkit-scrollbar { display: none; }
      .bm-batch-all { flex: 0 0 auto; height: 26px; padding: 0 7px; border: 0; border-radius: 6px; background: transparent; color: var(--bm-text); font: inherit; font-size: 11px; cursor: pointer; }
      .bm-batch-all:hover { background: var(--bm-hover); }
      .bm-batch-count { flex: 0 0 auto; font-size: 11px; color: var(--bm-muted); white-space: nowrap; }
      .bm-batch-spacer { flex: 1 1 auto; min-width: 2px; }
      .bm-batch-btn { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; height: 26px; padding: 0 8px; border: 1px solid var(--bm-line); border-radius: 6px; background: var(--bm-soft); color: var(--bm-text); font: inherit; font-size: 11px; cursor: pointer; white-space: nowrap; }
      .bm-batch-btn:hover:not(:disabled) { border-color: rgba(251,114,153,.5); color: #ffd6e2; }
      .bm-batch-btn:disabled { opacity: .35; cursor: not-allowed; }
      .bm-batch-btn.is-danger { color: #ff9a9a; }
      .bm-batch-btn.is-danger:hover:not(:disabled) { border-color: rgba(255,120,120,.55); color: #ffc0c0; }
      .bm-batch-btn.is-done { border-color: transparent; color: #ffb3c8; }
      .bm-cover { position: relative; display: grid; place-items: center; flex: 0 0 auto; overflow: hidden; background: linear-gradient(135deg, #2c303c, #1e2129); color: #666b79; }
      .bm-cover img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
      .bm-cover-fallback { display: grid; place-items: center; }
      .bm-cover-empty { background: #1a1c23; }
      .bm-track-main { flex: 1; min-width: 0; }
      .bm-track-title { font-size: 12.5px; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-all; }
      .bm-track.is-active .bm-track-title { color: #ffb3c8; }
      .bm-track-meta { display: flex; align-items: center; gap: 4px; margin-top: 2px; font-size: 10.5px; color: var(--bm-muted); min-width: 0; }
      .bm-track-author { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 55%; }
      .bm-dot { opacity: .55; }
      .bm-add { opacity: 0; transition: opacity .12s; width: 24px; height: 24px; }
      .bm-track:hover .bm-add { opacity: 1; }
      .bm-remove { opacity: 0; transition: opacity .12s; width: 24px; height: 24px; }
      .bm-track:hover .bm-remove { opacity: 1; }
      .bm-fav { width: 24px; height: 24px; padding-bottom: 2px; color: var(--bm-muted); font-size: 16px; line-height: 1; opacity: .65; }
      .bm-fav:hover { color: #ff9cba; opacity: 1; background: transparent; }
      .bm-fav.is-on { color: var(--bm-pink); opacity: 1; }
      .bm-dl { width: 24px; height: 24px; opacity: .55; transition: opacity .12s; }
      .bm-track:hover .bm-dl { opacity: .9; }
      .bm-dl:hover { opacity: 1; background: transparent; color: #9fe8c4; }
      .bm-dl.is-on { color: #6ee7a8; opacity: .95; }
      .bm-dl:disabled { opacity: .5; cursor: default; }
      .bm-media-card { margin: 8px 2px 8px; padding: 10px 11px; border: 1px solid var(--bm-line); border-radius: 10px; background: var(--bm-soft); }
      .bm-media-title { display: flex; align-items: center; gap: 6px; color: var(--bm-text); font-size: 11.5px; font-weight: 650; }
      .bm-media-path { margin-top: 5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--bm-muted); font-size: 10px; }
      .bm-media-stats { margin-top: 3px; color: var(--bm-muted); font-size: 10px; }
      .bm-media-note { margin-top: 4px; color: var(--bm-muted); font-size: 9.5px; line-height: 1.5; }
      .bm-media-error { color: #ff9fa8; }
      .bm-media-actions { display: flex; align-items: center; gap: 12px; margin-top: 8px; }
      .bm-media-actions .bm-btn.small { padding: 5px 9px; font-size: 10px; }
      .bm-mode-one { position: absolute; top: 1px; right: 2px; padding: 0 2px; border-radius: 4px; background: var(--bm-pink); color: #fff; font-size: 7px; font-weight: 800; line-height: 1.35; }
      .bm-lyrics-section { padding-bottom: 8px; }
      .bm-lyrics-head { display: flex; align-items: center; gap: 10px; padding: 2px 4px 10px; }
      .bm-lyrics-meta { flex: 1; min-width: 0; }
      .bm-lyrics-title { font-size: 14px; font-weight: 650; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .bm-lyrics-sub { margin-top: 3px; font-size: 10.5px; color: var(--bm-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-lyrics { height: clamp(240px, calc(100vh - 330px), 640px); overflow-y: auto; overflow-x: hidden; padding: 10px 6px 24px; scrollbar-width: thin; scroll-behavior: smooth; }
      .bm-lyric { display: block; width: 100%; padding: 7px 10px; border: 0; border-radius: 8px; background: none; color: var(--bm-muted); font: inherit; font-size: 13px; line-height: 1.6; text-align: left; cursor: pointer; transition: color .15s, background .15s, transform .15s; content-visibility: auto; contain-intrinsic-size: auto 34px; }
      .bm-lyric:hover { background: var(--bm-hover); color: var(--bm-text); }
      .bm-lyric.is-active { color: var(--bm-text-strong); font-weight: 650; background: rgba(251,114,153,.09); box-shadow: inset 2px 0 0 var(--bm-pink); transform: translateX(2px); }
      .bm-lyrics-tip { padding: 4px 0 2px; color: var(--bm-muted); font-size: 9.5px; text-align: center; }
      .bm-track.is-dragging { opacity: .4; }
      .bm-eq { display: inline-flex; align-items: flex-end; gap: 2px; height: 13px; flex: 0 0 auto; margin-right: 2px; }
      .bm-eq i { width: 2.5px; background: var(--bm-pink); border-radius: 2px; animation: bm-eq .9s ease-in-out infinite; }
      .bm-eq i:nth-child(1) { height: 55%; animation-delay: -.2s; }
      .bm-eq i:nth-child(2) { height: 100%; animation-delay: -.5s; }
      .bm-eq i:nth-child(3) { height: 70%; animation-delay: -.35s; }
      @keyframes bm-eq { 0%,100% { transform: scaleY(.45); } 50% { transform: scaleY(1); } }
      .bm-loadmore { display: block; width: 100%; height: 30px; margin: 8px 0 2px; border: 1px solid var(--bm-line); border-radius: 7px; background: var(--bm-soft); color: var(--bm-text); font-size: 11.5px; cursor: pointer; }
      .bm-loadmore:hover:not(:disabled) { border-color: rgba(251,114,153,.45); color: #ffb3c8; }
      .bm-count { margin-left: auto; color: var(--bm-muted); font-size: 10.5px; white-space: nowrap; }
      .bm-empty { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 44px 16px; text-align: center; }
      .bm-empty-icon { display: grid; place-items: center; width: 48px; height: 48px; border-radius: 15px; background: var(--bm-soft); color: var(--bm-muted); }
      .bm-empty-title { font-size: 12.5px; font-weight: 600; color: var(--bm-text); }
      .bm-empty-note { font-size: 11px; color: var(--bm-muted); max-width: 220px; line-height: 1.55; }
      .bm-error { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 2px 0 8px; padding: 7px 9px; border-radius: 7px; background: rgba(255,93,108,.1); border: 1px solid rgba(255,93,108,.22); color: #ff9fa8; font-size: 11px; }
      .bm-link { border: 0; background: none; padding: 0; color: var(--bm-pink); font-size: 11px; cursor: pointer; white-space: nowrap; }
      .bm-link:hover { text-decoration: underline; }
      .bm-toolbar { display: flex; align-items: center; gap: 6px; margin: 3px 0 7px; }
      .bm-playall { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 10px; border: 0; border-radius: 13px; background: var(--bm-pink); color: #fff; font-size: 11.5px; font-weight: 600; cursor: pointer; }
      .bm-playall:hover { filter: brightness(1.06); }
      .bm-playall:disabled { opacity: .65; cursor: default; filter: none; }
      .bm-detail-head { display: flex; align-items: center; gap: 8px; padding: 1px 0 6px; min-width: 0; }
      .bm-detail-name { min-width: 0; flex: 1; }
      .bm-detail-title { font-size: 12.5px; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-detail-sub { font-size: 10px; color: var(--bm-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-folders { display: flex; flex-direction: column; gap: 2px; }
      .bm-folder { display: flex; align-items: center; gap: 9px; padding: 7px 6px; border-radius: 8px; cursor: pointer; }
      .bm-folder:hover { background: var(--bm-hover); }
      .bm-folder-main { flex: 1; min-width: 0; }
      .bm-folder-title { font-size: 12.5px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-folder-meta { margin-top: 2px; font-size: 10.5px; color: var(--bm-muted); }
      .bm-mine-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 14px 4px 6px; color: var(--bm-muted); font-size: 11px; }
      .bm-mine-head:first-of-type { margin-top: 4px; }
      .bm-mine-head .bm-count { margin-left: auto; }
      .bm-mine-empty { margin: 2px 4px 6px; padding: 12px 12px; border: 1px dashed var(--bm-line); border-radius: 9px; color: var(--bm-muted); font-size: 10.5px; line-height: 1.6; }
      .bm-playlist-icon { display: grid; place-items: center; flex: 0 0 auto; width: 38px; height: 38px; border-radius: 10px; background: rgba(251,114,153,.1); color: #ff9cba; }
      .bm-link.danger { color: #ff8f99; }
      .bm-mine-tip { padding: 8px 4px 0; color: var(--bm-muted); font-size: 9.5px; text-align: center; }
      .bm-add-sheet { max-width: 330px; max-height: 78%; overflow-y: auto; }
      .bm-add-track { margin-bottom: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--bm-text); }
      .bm-add-label { margin: 10px 2px 5px; color: var(--bm-muted); font-size: 10px; }
      .bm-add-empty { margin: 0 2px 6px; color: var(--bm-muted); font-size: 10.5px; }
      .bm-add-option { display: flex; align-items: center; gap: 7px; width: 100%; margin-bottom: 4px; padding: 8px 9px; border: 1px solid var(--bm-line); border-radius: 8px; background: var(--bm-soft); color: var(--bm-text); font-size: 11.5px; text-align: left; cursor: pointer; }
      .bm-add-option:hover { border-color: rgba(251,114,153,.45); background: rgba(251,114,153,.07); }
      .bm-add-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-add-option .bm-count { margin-left: auto; }
      .bm-add-create { display: flex; gap: 6px; margin-top: 9px; }
      .bm-add-create input, .bm-prompt-input { flex: 1; min-width: 0; height: 31px; padding: 0 9px; border: 1px solid var(--bm-line); border-radius: 7px; outline: 0; background: var(--bm-soft); color: var(--bm-text); font: inherit; font-size: 11.5px; }
      .bm-add-create input:focus, .bm-prompt-input:focus { border-color: rgba(251,114,153,.5); }
      .bm-prompt-input { width: 100%; margin-top: 10px; flex: none; }
      .bm-now { margin-top: 2px; padding: 8px; border: 1px solid var(--bm-line); border-radius: 10px; background: var(--bm-soft); }
      .bm-queue-panel .bm-now { margin-top: 4px; }
      .bm-icon-btn.is-active { color: var(--bm-pink); background: rgba(251,114,153,.1); }
      .bm-icon-badge { position: absolute; top: -3px; right: -3px; display: grid; place-items: center; min-width: 14px; height: 14px; padding: 0 3px; border-radius: 7px; background: var(--bm-pink); color: #fff; font-size: 8px; font-weight: 700; line-height: 1; }
      .bm-download-page { padding-top: 2px; }
      .bm-download-page .bm-dl-media { margin: 0 0 12px; }
      .bm-download-page .bm-dl-list { gap: 8px; padding: 0 0 6px; }
      .bm-download-page .bm-dl-item { padding: 12px 13px 11px; border-radius: 10px; }
      .bm-download-page .bm-dl-title { font-size: 13px; }
      .bm-download-page .bm-dl-sub { font-size: 10.5px; }
      .bm-download-page .bm-dl-stat { font-size: 10.5px; }
      .bm-download-page .bm-dl-meter { height: 5px; margin-top: 8px; }
      .bm-dl-drawer { width: min(382px, 94%); }
      .bm-dl-body { display: flex; flex-direction: column; }
      .bm-dl-list { display: flex; flex-direction: column; gap: 7px; padding: 8px 1px 4px; }
      .bm-dl-item { padding: 9px 10px 8px; border: 1px solid var(--bm-line); border-radius: 9px; background: var(--bm-soft); }
      .bm-dl-item.is-running { border-color: rgba(251,114,153,.3); background: rgba(251,114,153,.045); }
      .bm-dl-item.is-done { border-color: rgba(110,231,168,.2); }
      .bm-dl-item.is-error { border-color: rgba(255,93,108,.28); background: rgba(255,93,108,.045); }
      .bm-dl-top { display: flex; align-items: flex-start; gap: 8px; }
      .bm-dl-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--bm-text); font-size: 11.5px; font-weight: 600; line-height: 1.45; }
      .bm-dl-pct { flex: 0 0 auto; color: var(--bm-pink); font-size: 9.5px; font-variant-numeric: tabular-nums; }
      .bm-dl-sub { margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--bm-muted); font-size: 9.5px; }
      .bm-dl-meter { height: 4px; margin-top: 7px; overflow: hidden; border-radius: 4px; background: var(--bm-hover); }
      .bm-dl-meter > span { display: block; height: 100%; border-radius: 4px; background: var(--bm-pink); transition: width .3s ease; }
      .bm-dl-item.is-done .bm-dl-meter > span { background: #6ee7a8; }
      .bm-dl-item.is-error .bm-dl-meter > span { background: #ff5d6c; }
      .bm-dl-stat { margin-top: 5px; color: var(--bm-muted); font-size: 9.5px; font-variant-numeric: tabular-nums; }
      .bm-dl-item.is-running .bm-dl-stat { color: #ffb3c8; }
      .bm-dl-item.is-done .bm-dl-stat { color: #8fe0b9; }
      .bm-dl-error { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #ff9fa8; }
      .bm-dl-empty { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 42px 14px 24px; text-align: center; }
      .bm-dl-foot { display: flex; align-items: center; gap: 10px; margin-top: auto; padding: 8px 2px 2px; border-top: 1px solid var(--bm-line); }
      .bm-dl-foot .bm-count { margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
      .bm-drawer {
        position: absolute; top: 96px; right: 0; bottom: 82px; width: min(342px, 90%);
        z-index: 60; display: flex; flex-direction: column; padding: 10px 10px 6px;
        border-left: 1px solid var(--bm-line);
        background: color-mix(in srgb, var(--bm-solid) 94%, transparent);
        -webkit-backdrop-filter: blur(20px) saturate(1.35);
        backdrop-filter: blur(20px) saturate(1.35);
        box-shadow: -18px 0 40px rgba(0,0,0,.38);
        transform: translateX(102%); visibility: hidden; pointer-events: none;
        transition: transform .18s ease, visibility .18s ease;
      }
      .bm-drawer.is-open { transform: none; visibility: visible; pointer-events: auto; }
      .bm-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px 8px; border-bottom: 1px solid var(--bm-line); flex: 0 0 auto; }
      .bm-drawer-title { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; font-weight: 600; color: var(--bm-text); }
      .bm-drawer-title .bm-count { margin-left: 1px; }
      .bm-drawer-actions { display: flex; align-items: center; gap: 3px; flex: 0 0 auto; }
      .bm-drawer-body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 4px 1px 8px; }
      .bm-root[data-page="page"] .bm-drawer { top: 96px; }
      @media (max-width: 460px) { .bm-drawer { width: 100%; } }
      .bm-now-label { display: flex; align-items: center; gap: 5px; margin-bottom: 6px; font-size: 10px; color: #ff9cba; letter-spacing: .4px; }
      .bm-now-card { display: flex; align-items: center; gap: 9px; min-width: 0; }
      .bm-now-main { flex: 1; min-width: 0; }
      .bm-now-title { font-size: 12.5px; font-weight: 600; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .bm-now-author { margin-top: 2px; font-size: 10.5px; color: var(--bm-muted); }
      .bm-queue-head { display: flex; align-items: center; justify-content: space-between; margin: 14px 2px 5px; font-size: 11px; color: var(--bm-muted); }
      .bm-queue { display: flex; flex-direction: column; gap: 1px; }
      .bm-queue-row { display: flex; align-items: center; gap: 3px; padding: 4px 4px 4px 1px; border-radius: 7px; min-width: 0; }
      .bm-queue-row:hover { background: var(--bm-hover); }
      .bm-queue-row.is-dragging { opacity: .45; }
      .bm-grip { color: var(--bm-muted); font-size: 10px; letter-spacing: -2px; cursor: grab; padding: 0 2px; user-select: none; }
      .bm-queue-main { flex: 1; min-width: 0; padding: 2px 3px; cursor: pointer; }
      .bm-queue-title { font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-queue-meta { margin-top: 1px; font-size: 10px; color: var(--bm-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-login { display: flex; flex-direction: column; align-items: center; gap: 13px; padding: 26px 20px 20px; }
      .bm-login-brand { display: flex; align-items: center; gap: 9px; align-self: flex-start; }
      .bm-login-title { font-size: 14px; font-weight: 700; }
      .bm-login-sub { font-size: 10.5px; color: var(--bm-muted); }
      .bm-qr { position: relative; width: 172px; height: 172px; padding: 9px; border-radius: 13px; background: #fff; box-shadow: 0 8px 28px rgba(0,0,0,.35); display: grid; place-items: center; }
      .bm-qr-svg, .bm-qr-svg svg { width: 154px; height: 154px; display: block; }
      .bm-qr-loading, .bm-qr-expired { display: grid; place-items: center; width: 154px; height: 154px; border-radius: 8px; background: #f4f5f7; color: #9aa0ac; }
      .bm-qr-expired { color: #fb7299; }
      .bm-login-status { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--bm-text); text-align: center; }
      .bm-dot-live { width: 6px; height: 6px; border-radius: 50%; background: #37c78a; box-shadow: 0 0 0 3px rgba(55,199,138,.15); animation: bm-pulse 1.6s ease-in-out infinite; }
      .bm-dot-live.is-ok { background: var(--bm-pink); box-shadow: 0 0 0 3px rgba(251,114,153,.15); }
      @keyframes bm-pulse { 50% { opacity: .45; } }
      .bm-login-error { max-width: 250px; color: #ff8f99; font-size: 10.5px; text-align: center; line-height: 1.5; }
      .bm-btn { height: 30px; padding: 0 16px; border: 0; border-radius: 7px; background: var(--bm-pink); color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }
      .bm-btn:hover:not(:disabled) { filter: brightness(1.06); }
      .bm-btn:disabled { opacity: .5; cursor: default; }
      .bm-btn.ghost { background: var(--bm-hover); color: var(--bm-text); }
      .bm-btn.danger { background: #d94f62; }
      .bm-login-note { max-width: 260px; color: var(--bm-muted); font-size: 9.5px; line-height: 1.6; text-align: center; }
      .bm-login-hint { max-width: 250px; color: var(--bm-muted); font-size: 10px; line-height: 1.5; text-align: center; }
      .bm-auth-error { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 46px 18px; text-align: center; }
      .bm-player { flex: 0 0 auto; border-top: 1px solid var(--bm-line); background: color-mix(in srgb, var(--bm-solid) 55%, transparent); -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); padding: 0 8px 7px; }
      .bm-progress-row { display: flex; align-items: center; gap: 7px; height: 16px; padding: 0 2px; }
      .bm-progress { position: relative; flex: 1; height: 14px; margin: 0 3px; cursor: pointer; touch-action: none; user-select: none; outline: none; }
      .bm-progress-track { position: absolute; left: 0; right: 0; top: 50%; height: 3px; margin-top: -1.5px; border-radius: 3px; background: var(--bm-hover); overflow: hidden; }
      .bm-progress-track i { display: block; height: 100%; border-radius: 3px; background: var(--bm-pink); transition: width .12s linear; }
      .bm-progress-thumb { position: absolute; top: 50%; width: 9px; height: 9px; margin: -4.5px 0 0 -4.5px; border-radius: 50%; background: var(--bm-pink); opacity: 0; transition: opacity .15s; pointer-events: none; }
      .bm-player:hover .bm-progress-thumb, .bm-progress:focus-visible .bm-progress-thumb, .bm-progress:active .bm-progress-thumb { opacity: 1; }
      .bm-progress:focus-visible .bm-progress-track i { box-shadow: 0 0 0 1px rgba(251,114,153,.35); }
      .bm-time { min-width: 72px; text-align: right; font-size: 9px; color: var(--bm-muted); font-variant-numeric: tabular-nums; }
      .bm-player-main { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .bm-player-info { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1; }
      .bm-player-text { min-width: 0; }
      .bm-player-title { font-size: 11px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-player-sub { margin-top: 1px; font-size: 9.5px; color: var(--bm-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-controls { display: flex; align-items: center; gap: 1px; flex: 0 0 auto; }
      .bm-play-btn { display: grid; place-items: center; width: 30px; height: 30px; margin: 0 1px; border: 0; border-radius: 50%; background: var(--bm-pink); color: #fff; cursor: pointer; }
      .bm-play-btn:hover:not(:disabled) { filter: brightness(1.08); }
      .bm-play-btn:disabled { opacity: .4; cursor: default; }
      .bm-volume { display: flex; align-items: center; gap: 1px; }
      .bm-volume-range { width: 46px; height: 14px; margin: 0; accent-color: var(--bm-pink); cursor: pointer; }
      .bm-toast { position: absolute; left: 50%; bottom: 76px; transform: translateX(-50%); max-width: 86%; padding: 5px 11px; border-radius: 6px; background: color-mix(in srgb, var(--bm-panel) 94%, transparent); border: 1px solid var(--bm-line); color: var(--bm-text); font-size: 10.5px; z-index: 8; box-shadow: 0 6px 18px rgba(0,0,0,.3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .bm-modal-backdrop { position: absolute; inset: 0; z-index: 90; display: flex; align-items: center; justify-content: center; padding: 18px; background: rgba(0,0,0,.55); backdrop-filter: blur(2px); }
      .bm-modal { width: 100%; max-width: 290px; padding: 15px; border-radius: 11px; background: var(--bm-panel); border: 1px solid var(--bm-line); box-shadow: 0 16px 44px rgba(0,0,0,.5); }
      .bm-modal-title { font-size: 13px; font-weight: 650; }
      .bm-modal-text { margin-top: 6px; font-size: 11px; line-height: 1.6; color: var(--bm-muted); }
      .bm-modal-actions { display: flex; justify-content: flex-end; gap: 7px; margin-top: 14px; }
      .bm-skeleton { display: flex; flex-direction: column; gap: 6px; padding: 4px 0; }
      .bm-skeleton-row { display: flex; align-items: center; gap: 9px; padding: 5px 6px; }
      .bm-skeleton-cover { width: 40px; height: 40px; border-radius: 7px; background: var(--bm-hover); }
      .bm-skeleton-lines { flex: 1; display: flex; flex-direction: column; gap: 6px; }
      .bm-skeleton-line { height: 8px; border-radius: 4px; background: var(--bm-hover); }
      .bm-skeleton-line.w80 { width: 80%; }
      .bm-skeleton-line.w45 { width: 45%; }
      @media (max-width: 300px) {
        .bm-volume-range { display: none; }
        .bm-time { min-width: 0; }
      }
      .bm-top-player {
        position: relative; display: flex; align-items: center; gap: 8px;
        width: clamp(170px, 22vw, 300px); height: 32px; min-width: 0;
        margin: 0 4px; padding: 0 2px 1px; border: 0; border-radius: 7px;
        background: transparent; color: inherit; overflow: hidden;
      }
      .bm-top-meta { flex: 1; min-width: 0; line-height: 1.2; }
      .bm-top-title { font-size: 11.5px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-top-sub { margin-top: 1px; font-size: 9.5px; opacity: .55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-top-controls { display: flex; align-items: center; gap: 0; flex: 0 0 auto; }
      .bm-top-player .bm-icon-btn { width: 22px; height: 22px; color: inherit; opacity: .7; }
      .bm-top-player .bm-icon-btn:hover { background: rgba(128,128,128,.16); opacity: 1; }
      .bm-top-play {
        display: grid; place-items: center; width: 24px; height: 24px; margin: 0 1px;
        border: 0; border-radius: 50%; background: var(--bm-pink); color: #fff; cursor: pointer;
      }
      .bm-top-play:hover { filter: brightness(1.08); }
      .bm-top-progress { position: absolute; left: 3px; right: 3px; bottom: 0; height: 1.5px; border-radius: 2px; background: rgba(128,128,128,.22); overflow: hidden; }
      .bm-top-progress i { display: block; height: 100%; background: var(--bm-pink); transition: width .2s linear; }
    `

    const TOP_STYLE = `
      .bm-top-player {
        position: relative; display: flex; align-items: center; gap: 7px;
        width: clamp(170px, 22vw, 300px); height: 32px; max-height: 32px; min-width: 0;
        align-self: center; flex: 0 0 auto;
        margin: 0 4px; padding: 0 2px 1px; border: 0; border-radius: 7px;
        background: transparent; color: inherit; overflow: hidden;
      }
      .bm-top-player .bm-cover {
        flex: 0 0 auto; display: grid; place-items: center; overflow: hidden;
        background: rgba(128,128,128,.16); color: rgba(128,128,128,.8);
      }
      .bm-top-player .bm-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .bm-top-meta { flex: 1; min-width: 0; line-height: 1.2; }
      .bm-top-title { font-size: 11.5px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-top-sub { margin-top: 1px; font-size: 9.5px; opacity: .55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bm-top-controls { display: flex; align-items: center; gap: 0; flex: 0 0 auto; }
      .bm-top-player .bm-icon-btn {
        display: grid; place-items: center; width: 22px; height: 22px;
        padding: 0; border: 0; border-radius: 6px; background: transparent;
        color: inherit; opacity: .7; cursor: pointer;
      }
      .bm-top-player .bm-icon-btn:hover { background: rgba(128,128,128,.16); opacity: 1; }
      .bm-top-play {
        display: grid; place-items: center; width: 24px; height: 24px; margin: 0 1px;
        padding: 0; border: 0; border-radius: 50%; background: var(--bm-pink, #fb7299); color: #fff; cursor: pointer;
      }
      .bm-top-play:hover { filter: brightness(1.08); }
      .bm-top-progress { position: absolute; left: 3px; right: 3px; bottom: 0; height: 1.5px; border-radius: 2px; background: rgba(128,128,128,.22); overflow: hidden; }
      .bm-top-progress i { display: block; height: 100%; background: var(--bm-pink, #fb7299); transition: width .2s linear; }
    `

    function Glyph(props) {
      const size = props?.size || 18
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M9 18.2V6.1l9.4-2v10.7', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('ellipse', { cx: 6.8, cy: 18.2, rx: 2.3, ry: 1.9, fill: 'currentColor' }),
        h('ellipse', { cx: 16.2, cy: 16.8, rx: 2.3, ry: 1.9, fill: 'currentColor' }))
    }

    function SidebarMusicBody(props) {
      return h(BiliMusicBody, { ...props, inline: true })
    }

    // ------------------------------------------------------------------ apply

    function apply(ctx) {
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'bili-music',
      }, BiliMusicBody))

      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'bili-music-player',
        order: 8,
      }, HeaderPlayer))

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'bili-music',
        order: 22,
        label: () => 'B站音乐',
      }, Glyph))

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: ID,
        kind: KIND,
        title: () => 'B站音乐',
        guide: [{
          id: 'bili-music',
          order: 40,
          title: () => 'B站音乐',
          description: () => '关注、收藏与 UP 投稿，扫码登录后直接听',
          icon: () => h(Logo, { size: 28 }),
        }],
      }), 'bili-music: tab type')

      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: ID,
      }, SidebarMusicBody))

      // Stop the audio when the plugin is disabled or hot-reloaded. Without
      // this a detached media element can survive the UI and keep playing.
      ctx.effect(() => () => player.dispose(), 'bili-music: stop audio on dispose')
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply,
    }
  },
})
