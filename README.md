# B站音乐 · Bilibili Music for DeepSeek Harness

给 DeepSeek Harness 桌面版用的侧边栏插件：**在左侧栏里听 B 站，不加载视频画面**，登录一次就能同步关注、收藏夹和 UP 投稿，也支持热门、搜索、歌词、批量操作和本地歌单。

**当前版本：`1.1.3`** · [更新日志](CHANGELOG.md)

![B站音乐：发现页与底部播放条](docs/images/discover.png)

> 非官方插件，与哔哩哔哩无关联。仅供个人学习与自用，请遵守 B 站用户协议，不要用于批量抓取或商业分发。
>
> 界面截图使用示例数据，避免暴露个人账号内容。

## 一条命令安装

```bash
dsh plugin --profile desktop install git+https://github.com/YuYia222/dsh-bili-music.git
```

装完重启 DSH（或在「插件」里禁用再启用），左侧栏会出现 **B站音乐**。

不想用命令行：到 [Releases](https://github.com/YuYia222/dsh-bili-music/releases) 下载源码 ZIP，解压后在 DSH →「插件」→「安装插件」里选择解压出的目录（里面有 `package.json`）。

## 别人怎么更新

固定地址始终指向最新 release，重新执行一次就会覆盖同一个插件包：

```bash
dsh plugin --profile desktop install https://github.com/YuYia222/dsh-bili-music/releases/latest/download/dsh-bili-music.tgz
```

也可以在 DSH →「插件」→「安装插件」里粘贴这个地址。更新不会动 `~/.dsh-bili-music` 里的登录态、收藏和歌单；装完刷新页面（或重启 DSH）即可，B站音乐标题旁能看到版本号。

卸载：

```bash
dsh plugin --profile desktop remove @local/dsh-bili-music
```

## 它做什么

| 功能 | 说明 |
|---|---|
| **关注列表** | 读取你 B 站账号关注的人，点进去看 TA 的最新投稿 |
| **收藏夹** | 读取你的 B 站收藏夹与收藏内容，可整夹播放 |
| **播放全部** | UP 投稿和收藏夹详情的“播放全部”会先开始播第一首，同时在后台把剩余分页全部拉完加入队列，不用再点“全部加载” |
| **发现** | B 站热门视频 + 关键词搜索；点作者可直接进任意 UP 的投稿页，不需要先关注 |
| **只放声音** | 自动解析视频的音频流，由本机 DSH Host 代理播放，不渲染视频 |
| **本地缓存与下载** | 听过的音频缓存 24 小时；每首歌可单独下载到本地，播放时优先读本地文件；下载列表能看到每首歌的实时进度 |
| **歌词** | 读取 B 站 CC 字幕，按播放进度高亮，点歌词可跳转 |
| **播放模式** | 列表循环 / 单曲循环 / 随机播放，选择会记住 |
| **本地收藏与歌单** | 把任意视频收进插件收藏，自建歌单，支持改名、删除、拖动排序 |
| **批量操作** | 在 UP 投稿、收藏夹详情、搜索结果里批量收藏 / 加入歌单 / 下载；在「我的收藏」和歌单详情里批量移除 |
| **顶部播放条** | 回到聊天页时，Session 标题旁显示一条透明迷你播放条；进入 B站音乐页自动隐藏 |

### 歌词

![歌词页](docs/images/lyrics.png)

### 我的收藏与歌单

![我的收藏与歌单](docs/images/mine.png)

### 下载列表

![下载列表](docs/images/downloads.png)

单曲下载和批量下载都会进入同一个任务队列：列表里逐首显示“等待中 / 下载中 / 已下载 / 下载失败”，完成后可以直接在本地播放。标题栏的下载图标会显示进行中的任务数，点开就是下载列表页；下载目录、缓存占用和清理操作都在这一页顶部。

### 批量操作

![批量操作](docs/images/batch.png)

## 第一次用

1. 左侧栏点 **B站音乐**。
2. 页面中间会出现二维码，用手机 B 站 App 扫码登录；也可以点 **在浏览器中扫码登录**，在独立的 Edge 窗口里扫码（需要本机装有 `playwright-core`，没有就用页面里的二维码）。
3. 登录后默认进入 **关注**。点 UP 进详情；点 **收藏** 看 B 站收藏夹；点 **发现** 看热门或搜索。
4. 点任意一首开始播放。底部是播放条，右下角按钮打开播放队列抽屉；播放条右侧的循环按钮切换三种模式。
5. 每首歌右边的下载按钮会把音频加入下载列表；标题栏的下载图标打开下载列表页，能看到下载目录、缓存占用和每首歌的实时进度。
6. 在列表里点「批量」，勾选多首后可一次收藏、加入歌单或下载。
7. 点 **歌词** 看字幕；点 **我的** 管理插件收藏和歌单。

> 搜索到没关注的 UP：在「发现」里搜视频 → 点结果里的作者名，就进入 TA 的投稿页。

## 登录与数据

- **登录会保存在本机**：凭证同时写入 DSH 凭据存储和 `~/.dsh-bili-music/session.json`（权限 0600）。重启 DSH 会从两边取较新的一份恢复，不用每次扫码；只有 B 站会话过期或你手动退出才需要重登。
- **插件收藏/歌单**存在 `~/.dsh-bili-music/library.json`，与 B 站账号里的收藏夹互不影响。
- **本地音频**默认放 `F:\deepSeekHarness\另一个我\B站音乐`（没有这个目录时用 `~/Downloads\B站音乐`，也可用 `DSH_BILI_MUSIC_DIR` 指定）。`cache/` 里的缓存 24 小时没再用会自动清掉；`downloads/` 里手动下载的文件不会自动删除。
- **没有作者服务器，没有遥测**。插件只向 `bilibili.com` / `hdslb.com` / `bilivideo.com` 等 B 站域名发请求；音频由你本机的 DSH Host 代理，不经过第三方。
- 扫码登录获得的是 B 站网页端同一份登录态；在插件里退出只会清除插件保存的登录态，不会退出你浏览器里的 B 站网页登录。
- 数据都在你自己的电脑上。卸载插件不会自动删除 `~/.dsh-bili-music/`，需要的话手动删。

## 已知限制

- 目前只在 **Windows + Edge** 上完整验证过。
- 只播放视频的**第一个分 P**；多分 P / 合集暂未做选集。
- 一个歌单最多 500 首，最多 50 个歌单；插件收藏最多 500 首。
- B 站接口或 CDN 偶尔会慢，播放条会显示「缓冲中…」；大列表已做渲染优化，但低配机器上超长队列仍可能掉帧。
- 浏览器扫码登录依赖本机 `playwright-core`；没有时用页面内二维码即可，不影响其它功能。
- B 站改版可能导致接口失效，需要等更新。

## 从源码装 / 固定版本

想跟最新 `main`：

```bash
dsh plugin --profile desktop install git+https://github.com/YuYia222/dsh-bili-music.git
```

想固定版本就装标签，例如：

```bash
dsh plugin --profile desktop install git+https://github.com/YuYia222/dsh-bili-music.git#v1.1.3
```

这种方式也会保留登录态和本地歌单。

## 问题反馈

在 [Issues](https://github.com/YuYia222/dsh-bili-music/issues) 里贴：操作步骤、预期结果、实际结果（截图更好）。**不要贴 SESSDATA、cookie 或任何登录凭据。**

## 开发

```bash
git clone https://github.com/YuYia222/dsh-bili-music.git
```

源码只有两个半身：

- `index.js`：Host 半身，负责 B 站接口、WBI 签名、登录、收藏/歌单存取、字幕和音频代理。
- `client.js`：Client 半身，负责左侧栏页面、播放器和所有 UI。
- `docs/DETAIL.md`：实现细节与接口说明。

## License

MIT，见 [LICENSE](LICENSE)。
