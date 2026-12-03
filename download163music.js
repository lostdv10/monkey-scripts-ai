// ==UserScript==
// @name         网易云音乐下载助手（歌单多选版）
// @namespace    https://chatgpt.com/
// @version      0.3.0
// @description  单曲下载、歌单读取后自由勾选（全选/反选/搜索/Shift 连选）再批量下载；使用 weapi 加密接口，MP3 ID3 标签与封面写入（仅处理账号有权获取的音频）
// @author       OpenAI
// @match        https://music.163.com/*
// @match        https://*.music.163.com/*
// @noframes
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      163.com
// @connect      music.163.com
// @connect      126.net
// @connect      music.126.net
// @connect      netease.com
// ==/UserScript==

(() => {
  'use strict';

  /*
   * 网易云音乐下载助手 0.3.0
   *
   * 相对 0.2.0 的改动：
   * 1. 【修复】“接口返回的不是有效 JSON”：旧版请求的是未加密的 /api/ 接口，
   *    现在基本都不再返回 JSON。改为网页端自己使用的 weapi（AES + RSA 加密）接口。
   * 2. 【新增】歌单读取后弹出选择窗口：全选 / 反选 / 清空 / 搜索过滤 / Shift 连选。
   * 3. 【新增】可粘贴歌曲或歌单链接；脚本只在顶层页面运行（@noframes），避免出现两个按钮。
   * 4. 【新增】识别“仅试听片段”的资源并提示，不会把 30 秒试听当成整首歌下载。
   * 5. 【优化】请求失败时报错会附带 HTTP 状态与返回内容开头，便于排查。
   *
   * 重要限制：
   * - 只使用网易云网页端官方接口，并尊重当前账号权限（需要会员的歌曲请先登录会员账号）。
   * - 不破解会员鉴权、DRM 或付费限制。
   * - 只封装已经是 MP3 的音频；FLAC 等格式不会被伪装成 MP3。
   */

  const APP = 'NCM-Downloader';
  const VERSION = '0.3.0';
  const DEFAULTS = {
    quality: 'standard',
    concurrency: 2,
    includeCover: true
  };

  const state = {
    queue: [],
    running: 0,
    paused: false,
    settings: { ...DEFAULTS, ...(GM_getValue(`${APP}:settings`, {}) || {}) },
    lastRoute: ''
  };

  // ------------------------------
  // M00: 公共工具
  // ------------------------------
  const log = (...args) => console.info(`[${APP}]`, ...args);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const safeText = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  const saveSettings = () => GM_setValue(`${APP}:settings`, state.settings);
  const formatDuration = ms => {
    const total = Math.round((Number(ms) || 0) / 1000);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };

  function notify(message, type = 'info') {
    const node = document.createElement('div');
    node.className = `ncmd-toast ncmd-${type}`;
    node.textContent = message;
    document.body.appendChild(node);
    setTimeout(() => node.remove(), 3600);
  }

  function gmRequest({ url, method = 'GET', responseType = 'text', headers = {}, data, timeout = 30000, onprogress }) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, responseType, headers, data, timeout,
        withCredentials: true,
        onprogress: event => { if (onprogress) onprogress(event); },
        onload: response => {
          if (response.status < 200 || response.status >= 400) {
            reject(new Error(`HTTP ${response.status}: ${url}`));
            return;
          }
          resolve(response);
        },
        onerror: err => reject(new Error(`网络请求失败${err?.error ? `（${err.error}）` : ''}：${url.slice(0, 90)}`)),
        ontimeout: () => reject(new Error(`请求超时：${url.slice(0, 90)}`))
      });
    });
  }

  function parseJSONResponse(response, url) {
    let data;
    try {
      data = JSON.parse(response.responseText);
    } catch {
      const head = safeText(response.responseText).slice(0, 80);
      throw new Error(`接口返回的不是有效 JSON（HTTP ${response.status}，内容开头：${head || '空'}）[${url}]`);
    }
    if (data.code !== undefined && data.code !== 200) {
      const hint = (data.code === -460 || data.code === 405)
        ? '（请求过于频繁或被风控，请稍后再试）'
        : '';
      throw new Error((data.message || data.msg || `接口返回错误码 ${data.code}`) + hint);
    }
    return data;
  }

  async function getJSON(url) {
    const response = await gmRequest({ url, headers: { 'Referer': 'https://music.163.com/' } });
    return parseJSONResponse(response, url);
  }

  // ------------------------------
  // M00b: weapi 加密（网页端官方使用的接口格式）
  //   params    = base64(AES-CBC(base64(AES-CBC(json, 预设密钥)), 随机16位密钥))
  //   encSecKey = RSA(反转后的随机密钥)，无填充
  // ------------------------------
  const WEAPI = {
    presetKey: '0CoJUm6Qyw8W8jud',
    iv: '0102030405060708',
    exponent: '010001',
    modulus: 'e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7'
  };
  const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const textEncoder = new TextEncoder();

  function randomKey(length = 16) {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, b => BASE62[b % BASE62.length]).join('');
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  async function aesCbcBase64(plain, key) {
    const cryptoKey = await crypto.subtle.importKey('raw', textEncoder.encode(key), { name: 'AES-CBC' }, false, ['encrypt']);
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: textEncoder.encode(WEAPI.iv) }, cryptoKey, textEncoder.encode(plain)
    );
    return bytesToBase64(new Uint8Array(encrypted));
  }

  function modPow(base, exp, mod) {
    let result = 1n;
    base %= mod;
    while (exp > 0n) {
      if (exp & 1n) result = (result * base) % mod;
      exp >>= 1n;
      base = (base * base) % mod;
    }
    return result;
  }

  function rsaEncrypt(text) {
    const reversed = [...text].reverse().join('');
    const hex = Array.from(textEncoder.encode(reversed), b => b.toString(16).padStart(2, '0')).join('');
    const result = modPow(BigInt('0x' + hex), BigInt('0x' + WEAPI.exponent), BigInt('0x' + WEAPI.modulus));
    return result.toString(16).padStart(256, '0');
  }

  async function weapiEncrypt(payload) {
    const secKey = randomKey(16);
    const first = await aesCbcBase64(JSON.stringify(payload), WEAPI.presetKey);
    const params = await aesCbcBase64(first, secKey);
    return { params, encSecKey: rsaEncrypt(secKey) };
  }

  function getCsrf() {
    return document.cookie.match(/(?:^|;\s*)__csrf=([^;]*)/)?.[1] || '';
  }

  async function weapi(path, payload = {}) {
    const csrf = getCsrf();
    const body = await weapiEncrypt({ ...payload, csrf_token: csrf });
    const url = `https://music.163.com/weapi${path}?csrf_token=${encodeURIComponent(csrf)}`;
    const response = await gmRequest({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': 'https://music.163.com/',
        'Origin': 'https://music.163.com'
      },
      data: `params=${encodeURIComponent(body.params)}&encSecKey=${encodeURIComponent(body.encSecKey)}`
    });
    return parseJSONResponse(response, url);
  }

  // ------------------------------
  // M01: 页面识别（兼容 /#/song?id= 与 /song?id= 两种地址）
  // ------------------------------
  function parseTarget(text) {
    const source = String(text || '');
    const song = source.match(/\/song\?(?:[^#\s]*&)?id=(\d+)/) || source.match(/\/song\/(\d+)/);
    const playlist = source.match(/\/playlist\?(?:[^#\s]*&)?id=(\d+)/) || source.match(/\/playlist\/(\d+)/);
    if (song) return { type: 'song', id: song[1] };
    if (playlist) return { type: 'playlist', id: playlist[1] };
    return null;
  }

  function getRoute(inputText = '') {
    return parseTarget(inputText)
      || parseTarget(location.hash)
      || parseTarget(location.pathname + location.search)
      || { type: 'other', id: null };
  }

  // ------------------------------
  // M03: 歌曲信息
  // ------------------------------
  function normalizeSong(raw) {
    const artists = raw.ar || raw.artists || [];
    const album = raw.al || raw.album || {};
    return {
      id: String(raw.id),
      name: safeText(raw.name) || `未知歌曲-${raw.id}`,
      artists: artists.map(item => safeText(item.name)).filter(Boolean),
      album: {
        name: safeText(album.name),
        picUrl: album.picUrl || album.blurPicUrl || ''
      },
      publishTime: Number(raw.publishTime || album.publishTime || album.publishTimeStamp || 0),
      trackNumber: Number(raw.no || raw.trackNumber || 0),
      duration: Number(raw.dt || raw.duration || 0),
      status: 'pending',
      progress: 0,
      error: ''
    };
  }

  async function fetchSongsByIds(ids) {
    const list = ids.map(String);
    try {
      const data = await weapi('/v3/song/detail', {
        c: JSON.stringify(list.map(id => ({ id }))),
        ids: JSON.stringify(list)
      });
      if (data.songs?.length) return data.songs;
    } catch (error) {
      log('weapi 歌曲详情失败，尝试旧接口：', error);
    }
    const data = await getJSON(
      `https://music.163.com/api/song/detail/?id=${encodeURIComponent(list[0])}&ids=${encodeURIComponent(JSON.stringify(list))}`
    );
    return data.songs || [];
  }

  async function fetchSong(songId) {
    const songs = await fetchSongsByIds([songId]);
    if (!songs[0]) throw new Error(`未能取得歌曲信息（ID: ${songId}）`);
    return normalizeSong(songs[0]);
  }

  // ------------------------------
  // M04: 歌单管理
  // ------------------------------
  async function fetchPlaylist(playlistId) {
    let playlist;
    try {
      const data = await weapi('/v6/playlist/detail', { id: playlistId, n: 100000, s: 8 });
      playlist = data.playlist;
    } catch (error) {
      log('weapi 歌单详情失败，尝试旧接口：', error);
      const data = await getJSON(`https://music.163.com/api/playlist/detail?id=${encodeURIComponent(playlistId)}`);
      playlist = data.result || data.playlist;
    }
    if (!playlist) throw new Error('未能取得歌单信息（歌单可能为私密或已删除）');

    let tracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    // 接口通常只返回部分 tracks 详情，用 trackIds 补全剩余部分，同时保持歌单顺序。
    const orderedIds = (playlist.trackIds || []).map(item => String(item.id));
    const known = new Set(tracks.map(item => String(item.id)));
    const missing = orderedIds.filter(id => !known.has(id));
    for (let offset = 0; offset < missing.length; offset += 300) {
      tracks = tracks.concat(await fetchSongsByIds(missing.slice(offset, offset + 300)));
    }

    const byId = new Map();
    tracks.forEach(item => { if (item?.id != null) byId.set(String(item.id), normalizeSong(item)); });
    const ordered = orderedIds.length
      ? [...orderedIds.filter(id => byId.has(id)), ...[...byId.keys()].filter(id => !orderedIds.includes(id))]
      : [...byId.keys()];
    return {
      name: safeText(playlist.name) || '网易云歌单',
      songs: ordered.map(id => byId.get(id))
    };
  }

  // ------------------------------
  // M05: 音质请求
  // ------------------------------
  const QUALITY = {
    standard: { label: '标准' },
    higher: { label: '较高' },
    exhigh: { label: '极高' },
    lossless: { label: '无损' }
  };

  async function resolveAudio(song, quality) {
    const data = await weapi('/song/enhance/player/url/v1', {
      ids: JSON.stringify([Number(song.id)]),
      level: quality,
      encodeType: 'mp3'
    });
    const item = data.data?.[0];
    if (!item?.url) {
      throw new Error(`当前账号或当前音质没有可用音源（${QUALITY[quality]?.label || quality}）。可能需要登录或开通会员，或该歌曲已下架。`);
    }
    if (item.code && item.code !== 200) {
      throw new Error(item.message || `音频资源不可用（${item.code}）`);
    }
    if (item.freeTrialInfo) {
      throw new Error('该歌曲当前账号只能获取试听片段（需会员或购买），已跳过。');
    }
    return {
      url: item.url,
      type: item.type || '',
      bitrate: item.br || 0,
      size: item.size || 0,
      level: item.level || quality
    };
  }

  // ------------------------------
  // M06: 音频获取
  // ------------------------------
  async function fetchAudio(url, onProgress) {
    // 音源地址常为 http://，部分浏览器/脚本管理器会拦截明文请求；CDN 同时支持 https，优先使用。
    const https = url.replace(/^http:\/\//i, 'https://');
    const attempts = [
      { url: https, headers: { 'Referer': 'https://music.163.com/' } },
      { url: https, headers: {} },
      ...(https !== url ? [{ url, headers: { 'Referer': 'https://music.163.com/' } }, { url, headers: {} }] : [])
    ];
    let lastError;
    for (const attempt of attempts) {
      try {
        const response = await gmRequest({
          url: attempt.url,
          responseType: 'arraybuffer',
          timeout: 120000,
          headers: attempt.headers,
          onprogress: event => {
            if (event.lengthComputable && onProgress) {
              onProgress(Math.round(event.loaded / event.total * 100));
            }
          }
        });
        const bytes = new Uint8Array(response.response);
        if (!bytes.length) throw new Error('音频文件为空');
        return bytes;
      } catch (error) {
        lastError = error;
        log('音频下载方案失败，尝试下一个：', attempt.url.slice(0, 60), error.message);
      }
    }
    throw lastError;
  }

  // ------------------------------
  // M07: MP3 格式校验
  // ------------------------------
  function isMP3(bytes) {
    if (bytes.length < 4) return false;
    const id3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
    const frame = bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0;
    return id3 || frame;
  }

  // ------------------------------
  // M08: ID3v2.3 标签写入（含 APIC 封面）
  // ------------------------------
  function concatBytes(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.length; }
    return result;
  }

  function syncSafe(size) {
    return new Uint8Array([
      (size >> 21) & 0x7F, (size >> 14) & 0x7F,
      (size >> 7) & 0x7F, size & 0x7F
    ]);
  }

  function frame(id, payload) {
    const header = new Uint8Array(10);
    for (let i = 0; i < 4; i++) header[i] = id.charCodeAt(i);
    const size = payload.length;
    header.set(syncSafe(size), 4);
    return concatBytes([header, payload]);
  }

  function textFrame(id, value) {
    const text = String(value ?? '');
    const encoded = new Uint8Array(new TextEncoder().encode(text));
    return frame(id, concatBytes([new Uint8Array([3]), encoded]));
  }

  function apicFrame(imageBytes, mime) {
    const mimeBytes = new TextEncoder().encode(mime || 'image/jpeg');
    const description = new Uint8Array([0]);
    const payload = concatBytes([
      new Uint8Array([0]), mimeBytes, new Uint8Array([0]),
      new Uint8Array([3]), description, imageBytes
    ]);
    return frame('APIC', payload);
  }

  async function fetchCover(url) {
    if (!url) return null;
    const response = await gmRequest({ url, responseType: 'arraybuffer', timeout: 30000 });
    const bytes = new Uint8Array(response.response);
    const contentType = response.responseHeaders?.match(/content-type:\s*([^;\r\n]+)/i)?.[1]?.trim();
    const mime = contentType?.startsWith('image/') ? contentType : 'image/jpeg';
    return { bytes, mime };
  }

  async function writeID3(mp3Bytes, song) {
    const artists = song.artists.join('; ');
    const year = song.publishTime ? new Date(song.publishTime).getFullYear() : '';
    const frames = [
      textFrame('TIT2', song.name),
      textFrame('TPE1', artists),
      textFrame('TALB', song.album.name),
      ...(year ? [textFrame('TYER', String(year))] : []),
      ...(song.trackNumber ? [textFrame('TRCK', String(song.trackNumber))] : [])
    ];

    if (state.settings.includeCover && song.album.picUrl) {
      try {
        const cover = await fetchCover(song.album.picUrl);
        if (cover) frames.push(apicFrame(cover.bytes, cover.mime));
      } catch (error) {
        log('封面获取失败，继续写入其他标签：', error);
      }
    }

    const body = concatBytes(frames);
    const header = concatBytes([
      new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0]),
      syncSafe(body.length)
    ]);
    const tag = concatBytes([header, body]);

    // 已有 ID3v2 标签时先跳过旧标签，避免重复堆叠。
    let audioStart = 0;
    if (mp3Bytes[0] === 0x49 && mp3Bytes[1] === 0x44 && mp3Bytes[2] === 0x33) {
      const oldSize = ((mp3Bytes[6] & 0x7F) << 21) |
        ((mp3Bytes[7] & 0x7F) << 14) |
        ((mp3Bytes[8] & 0x7F) << 7) |
        (mp3Bytes[9] & 0x7F);
      audioStart = 10 + oldSize;
      if (mp3Bytes[5] & 0x10) audioStart += 10;
    }
    return concatBytes([tag, mp3Bytes.slice(audioStart)]);
  }

  // ------------------------------
  // M09: 文件命名与下载
  // ------------------------------
  function safeFilename(song) {
    const artists = song.artists.length ? song.artists.join('; ') : '未知歌手';
    const raw = `${song.name} - ${artists}`;
    return raw.replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/g, '').slice(0, 180) + '.mp3';
  }

  function triggerDownload(bytes, filename) {
    const blob = new Blob([bytes], { type: 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    const revokeLater = ms => setTimeout(() => URL.revokeObjectURL(url), ms);

    // 优先用浏览器原生 <a download>。注意：链接不能挂进页面，
    // 否则网易云页面的全局点击监听会把它当成站内路由，导致地址变成 #blob:... 而不下载。
    const hrefBefore = location.href;
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.addEventListener('click', event => event.stopPropagation());
      a.click(); // 未插入文档，页面的监听器收不到这次点击
      revokeLater(60000);
      // 保险：万一页面仍被改成 #blob:，恢复原地址
      setTimeout(() => {
        if (location.hash.startsWith('#blob:')) history.replaceState(null, '', hrefBefore);
      }, 300);
      return;
    } catch (error) {
      log('<a download> 失败，改用 GM_download：', error);
    }

    try {
      GM_download({
        url,
        name: filename,
        saveAs: false,
        onload: () => revokeLater(10000),
        onerror: error => log('GM_download 也失败了：', error)
      });
    } catch (error) {
      log('GM_download 不可用：', error);
    }
  }

  // ------------------------------
  // M10: 任务队列与状态
  // ------------------------------
  function updateTask(task, status, progress = task.progress, error = '') {
    task.status = status;
    task.progress = progress;
    task.error = error;
    renderTasks();
  }

  async function processTask(task) {
    try {
      updateTask(task, '获取音源', 5);
      const audio = await resolveAudio(task, state.settings.quality);
      task.audioInfo = audio;

      updateTask(task, '下载音频', 15);
      const raw = await fetchAudio(audio.url, progress => {
        task.progress = 15 + Math.round(progress * 0.65);
        renderTasks();
      });

      if (!isMP3(raw)) {
        throw new Error(`返回格式不是 MP3（实际格式：${audio.type || '未知'}）。请把音质改为“标准/较高/极高”再试。`);
      }

      updateTask(task, '写入标签', 85);
      const tagged = await writeID3(raw, task);

      updateTask(task, '保存文件', 95);
      triggerDownload(tagged, safeFilename(task));
      updateTask(task, '已完成', 100);
    } catch (error) {
      log(`歌曲 ${task.name} 下载失败：`, error);
      updateTask(task, '失败', task.progress, error.message || String(error));
    }
  }

  async function pumpQueue() {
    if (state.paused) return;
    while (!state.paused && state.running < state.settings.concurrency) {
      const task = state.queue.find(item => item.status === 'pending');
      if (!task) break;
      state.running++;
      task.status = '获取音源';
      processTask(task).finally(async () => {
        await sleep(400 + Math.random() * 400); // 稍作间隔，降低被风控的概率
        state.running--;
        pumpQueue();
      });
    }
  }

  function enqueue(songs) {
    const existing = new Set(state.queue.map(item => item.id));
    const fresh = songs.filter(song => !existing.has(song.id));
    state.queue.push(...fresh);
    renderTasks();
    if (fresh.length) notify(`已加入 ${fresh.length} 首歌曲`);
    else notify('所选歌曲都已在队列中', 'error');
    pumpQueue();
    return fresh.length;
  }

  // ------------------------------
  // M02: UI
  // ------------------------------
  GM_addStyle(`
    #ncmd-launcher{position:fixed;right:22px;bottom:24px;z-index:999999;background:#e60026;color:#fff;border:0;border-radius:24px;padding:11px 17px;font:14px/1.2 Arial,sans-serif;box-shadow:0 4px 18px #0004;cursor:pointer}
    #ncmd-panel{position:fixed;right:20px;bottom:76px;width:min(430px,calc(100vw - 32px));max-height:min(76vh,720px);overflow:auto;z-index:999999;background:#fff;color:#222;border:1px solid #ddd;border-radius:12px;box-shadow:0 8px 32px #0004;font:14px/1.5 Arial,sans-serif}
    #ncmd-panel *,#ncmd-overlay *{box-sizing:border-box}
    .ncmd-head{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:13px 15px;background:#e60026;color:white;border-radius:12px 12px 0 0;font-weight:bold}
    .ncmd-head span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ncmd-body{padding:14px}
    .ncmd-actions{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
    .ncmd-btn{border:0;border-radius:7px;padding:9px 12px;background:#e60026;color:white;cursor:pointer;font-size:14px}
    .ncmd-btn.secondary{background:#eee;color:#222}
    .ncmd-btn.small{padding:5px 10px;font-size:13px}
    .ncmd-btn:disabled{opacity:.5;cursor:not-allowed}
    .ncmd-field{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:8px 0}
    .ncmd-field select,.ncmd-input{padding:6px 8px;border:1px solid #ccc;border-radius:6px;background:white;color:#222;font-size:14px}
    .ncmd-input{width:100%}
    .ncmd-note{font-size:12px;color:#666;background:#f7f7f7;padding:9px;border-radius:7px;margin:10px 0}
    .ncmd-task{padding:9px 0;border-bottom:1px solid #eee}
    .ncmd-task-title{font-weight:600;overflow-wrap:anywhere}
    .ncmd-task-meta{font-size:12px;color:#666}
    .ncmd-progress{height:5px;background:#eee;border-radius:5px;overflow:hidden;margin-top:5px}
    .ncmd-progress>i{display:block;height:100%;background:#e60026}
    .ncmd-error{font-size:12px;color:#b00020;overflow-wrap:anywhere}
    .ncmd-toast{position:fixed;right:22px;bottom:75px;z-index:1000010;background:#222;color:#fff;padding:10px 14px;border-radius:8px;box-shadow:0 3px 15px #0004;max-width:80vw}
    .ncmd-toast.ncmd-error{background:#9b1c1c}
    .ncmd-close{background:transparent;color:white;border:0;font-size:22px;line-height:1;cursor:pointer}

    #ncmd-overlay{position:fixed;inset:0;z-index:1000001;background:#0007;display:flex;align-items:center;justify-content:center;padding:16px}
    .ncmd-modal{display:flex;flex-direction:column;width:min(680px,100%);height:min(82vh,760px);background:#fff;color:#222;border-radius:12px;box-shadow:0 10px 40px #0006;font:14px/1.5 Arial,sans-serif;overflow:hidden}
    .ncmd-pk-tools{padding:10px 14px 0;border-bottom:1px solid #eee}
    .ncmd-pk-tools .ncmd-actions{margin:8px 0;align-items:center}
    .ncmd-pk-list{flex:1;overflow:auto}
    .ncmd-row{display:flex;align-items:center;gap:10px;padding:7px 14px;border-bottom:1px solid #f0f0f0;cursor:pointer;user-select:none}
    .ncmd-row:hover{background:#f6f6f6}
    .ncmd-row.sel{background:#fff1f3}
    .ncmd-row.off{opacity:.45;cursor:not-allowed}
    .ncmd-row input{flex:none;width:16px;height:16px;accent-color:#e60026}
    .ncmd-row .idx{flex:none;width:34px;text-align:right;color:#999;font-size:12px}
    .ncmd-row .txt{flex:1;min-width:0}
    .ncmd-row .txt b{display:block;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ncmd-row .txt small{display:block;color:#777;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ncmd-row .dur{flex:none;color:#888;font-size:12px}
    .ncmd-pk-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:11px 14px;border-top:1px solid #eee}
    .ncmd-empty{padding:30px;text-align:center;color:#888}
    @media(prefers-color-scheme:dark){
      #ncmd-panel,.ncmd-modal{background:#202124;color:#eee;border-color:#444}
      .ncmd-task,.ncmd-pk-tools,.ncmd-pk-foot,.ncmd-row{border-color:#444}
      .ncmd-note{background:#303134;color:#ccc}
      .ncmd-field select,.ncmd-input{background:#303134;color:#eee;border-color:#555}
      .ncmd-btn.secondary{background:#444;color:#eee}
      .ncmd-progress{background:#444}
      .ncmd-row:hover{background:#2c2d30}.ncmd-row.sel{background:#3a2227}
      .ncmd-row .txt small,.ncmd-row .dur{color:#aaa}
    }
  `);

  function ensureUI() {
    if (document.getElementById('ncmd-launcher')) return;
    const launcher = document.createElement('button');
    launcher.id = 'ncmd-launcher';
    launcher.textContent = '♫ 下载助手';
    launcher.addEventListener('click', togglePanel);
    document.body.appendChild(launcher);
  }

  function togglePanel() {
    const old = document.getElementById('ncmd-panel');
    if (old) { old.remove(); return; }
    const panel = document.createElement('section');
    panel.id = 'ncmd-panel';
    panel.innerHTML = `
      <div class="ncmd-head"><span>网易云音乐下载助手 v${VERSION}</span><button class="ncmd-close" id="ncmd-close">×</button></div>
      <div class="ncmd-body">
        <div class="ncmd-field"><label for="ncmd-quality">音质请求</label>
          <select id="ncmd-quality">
            <option value="standard">标准</option><option value="higher">较高</option>
            <option value="exhigh">极高</option><option value="lossless">无损</option>
          </select>
        </div>
        <div class="ncmd-field"><label for="ncmd-concurrency">同时下载任务</label>
          <select id="ncmd-concurrency"><option value="1">1</option><option value="2">2</option><option value="3">3</option></select>
        </div>
        <div class="ncmd-field"><label><input type="checkbox" id="ncmd-cover"> 写入专辑封面</label></div>
        <input class="ncmd-input" id="ncmd-url" placeholder="可选：粘贴歌曲/歌单链接（留空则使用当前页面）">
        <div class="ncmd-actions">
          <button class="ncmd-btn" id="ncmd-current">下载当前歌曲</button>
          <button class="ncmd-btn" id="ncmd-playlist">读取歌单并选择…</button>
        </div>
        <div class="ncmd-actions">
          <button class="ncmd-btn secondary" id="ncmd-pause">暂停队列</button>
          <button class="ncmd-btn secondary" id="ncmd-resume">继续队列</button>
          <button class="ncmd-btn secondary" id="ncmd-clear">清空已完成</button>
        </div>
        <div class="ncmd-note">仅下载当前账号有权获取的音频；会员歌曲请先登录会员账号。无损资源若返回 FLAC 等格式，会提示格式不符，不会伪装成 MP3。浏览器可能会询问是否允许多个文件下载。</div>
        <div id="ncmd-summary" class="ncmd-task-meta">队列为空</div>
        <div id="ncmd-tasks"></div>
      </div>`;
    document.body.appendChild(panel);

    panel.querySelector('#ncmd-quality').value = state.settings.quality;
    panel.querySelector('#ncmd-concurrency').value = String(state.settings.concurrency);
    panel.querySelector('#ncmd-cover').checked = state.settings.includeCover;

    panel.querySelector('#ncmd-close').onclick = () => panel.remove();
    panel.querySelector('#ncmd-quality').onchange = event => {
      state.settings.quality = event.target.value; saveSettings();
    };
    panel.querySelector('#ncmd-concurrency').onchange = event => {
      state.settings.concurrency = Number(event.target.value); saveSettings(); pumpQueue();
    };
    panel.querySelector('#ncmd-cover').onchange = event => {
      state.settings.includeCover = event.target.checked; saveSettings();
    };
    const urlInput = panel.querySelector('#ncmd-url');
    panel.querySelector('#ncmd-current').onclick = () => addCurrentSong(urlInput.value);
    panel.querySelector('#ncmd-playlist').onclick = () => openPlaylistPicker(urlInput.value);
    panel.querySelector('#ncmd-pause').onclick = () => { state.paused = true; notify('队列已暂停'); };
    panel.querySelector('#ncmd-resume').onclick = () => { state.paused = false; notify('队列继续运行'); pumpQueue(); };
    panel.querySelector('#ncmd-clear').onclick = () => {
      state.queue = state.queue.filter(task => !['已完成', '失败'].includes(task.status));
      renderTasks();
    };
    renderTasks();
  }

  function renderTasks() {
    const panel = document.getElementById('ncmd-panel');
    if (!panel) return;
    const target = panel.querySelector('#ncmd-tasks');
    const summary = panel.querySelector('#ncmd-summary');
    if (!target || !summary) return;

    const done = state.queue.filter(task => task.status === '已完成').length;
    const failed = state.queue.filter(task => task.status === '失败').length;
    const pending = state.queue.filter(task => task.status === 'pending').length;
    const active = state.queue.length - done - failed - pending;
    summary.textContent = state.queue.length
      ? `总计 ${state.queue.length} 首 · 进行中 ${active} · 等待 ${pending} · 完成 ${done} · 失败 ${failed}`
      : '队列为空';

    target.innerHTML = state.queue.map((task, index) => `
      <div class="ncmd-task">
        <div class="ncmd-task-title">${index + 1}. ${escapeHTML(task.name)}</div>
        <div class="ncmd-task-meta">${escapeHTML(task.artists.join('; ') || '未知歌手')} · ${escapeHTML(task.status === 'pending' ? '等待中' : task.status)} ${task.progress ? `${task.progress}%` : ''}</div>
        <div class="ncmd-progress"><i style="width:${Math.max(0, Math.min(100, task.progress || 0))}%"></i></div>
        ${task.error ? `<div class="ncmd-error">${escapeHTML(task.error)}</div>` : ''}
        ${task.status === '失败' ? `<button class="ncmd-btn secondary small" data-retry="${escapeHTML(task.id)}">重试</button>` : ''}
      </div>`).join('');

    target.querySelectorAll('[data-retry]').forEach(button => {
      button.onclick = () => {
        const task = state.queue.find(item => item.id === button.dataset.retry);
        if (task) { task.status = 'pending'; task.progress = 0; task.error = ''; pumpQueue(); renderTasks(); }
      };
    });
  }

  async function addCurrentSong(inputText = '') {
    const route = getRoute(inputText);
    if (route.type !== 'song') {
      notify(route.type === 'playlist' ? '这是歌单链接，请点“读取歌单并选择…”' : '请先打开一首歌曲页面，或粘贴歌曲链接', 'error');
      return;
    }
    try {
      enqueue([await fetchSong(route.id)]);
    } catch (error) { notify(error.message, 'error'); log(error); }
  }

  // ------------------------------
  // M04b: 歌单选择窗口（全选 / 反选 / 清空 / 搜索 / Shift 连选）
  // ------------------------------
  function closePicker() {
    document.getElementById('ncmd-overlay')?.remove();
  }

  async function openPlaylistPicker(inputText = '') {
    const route = getRoute(inputText);
    if (route.type !== 'playlist') {
      notify(route.type === 'song' ? '这是单曲链接，请点“下载当前歌曲”' : '请先打开一个歌单页面，或粘贴歌单链接', 'error');
      return;
    }
    try {
      notify('正在读取歌单……');
      const playlist = await fetchPlaylist(route.id);
      if (!playlist.songs.length) throw new Error('歌单中没有读取到歌曲');
      showPicker(playlist);
    } catch (error) { notify(error.message, 'error'); log(error); }
  }

  function showPicker(playlist) {
    closePicker();
    const songs = playlist.songs;
    const queuedIds = new Set(state.queue.map(task => task.id));
    const selected = new Set();
    let visible = songs;
    let lastIndex = null;

    const overlay = document.createElement('div');
    overlay.id = 'ncmd-overlay';
    overlay.innerHTML = `
      <div class="ncmd-modal" role="dialog" aria-label="选择要下载的歌曲">
        <div class="ncmd-head"><span>${escapeHTML(playlist.name)}（${songs.length} 首）</span><button class="ncmd-close" data-act="close" title="关闭">×</button></div>
        <div class="ncmd-pk-tools">
          <input class="ncmd-input" id="ncmd-pk-filter" placeholder="搜索歌名 / 歌手 / 专辑（全选只作用于搜索结果）">
          <div class="ncmd-actions">
            <button class="ncmd-btn secondary small" data-act="all">全选</button>
            <button class="ncmd-btn secondary small" data-act="invert">反选</button>
            <button class="ncmd-btn secondary small" data-act="none">清空</button>
            <span class="ncmd-task-meta">提示：按住 Shift 点击可连选一段</span>
          </div>
        </div>
        <div class="ncmd-pk-list" id="ncmd-pk-list"></div>
        <div class="ncmd-pk-foot">
          <span class="ncmd-task-meta" id="ncmd-pk-count"></span>
          <button class="ncmd-btn" id="ncmd-pk-go">下载所选</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const listEl = overlay.querySelector('#ncmd-pk-list');
    const countEl = overlay.querySelector('#ncmd-pk-count');
    const goBtn = overlay.querySelector('#ncmd-pk-go');
    const filterEl = overlay.querySelector('#ncmd-pk-filter');
    const selectable = song => !queuedIds.has(song.id);

    function updateCount() {
      countEl.textContent = `已选 ${selected.size} / 共 ${songs.length} 首` +
        (visible.length !== songs.length ? `（当前显示 ${visible.length}）` : '');
      goBtn.disabled = selected.size === 0;
      goBtn.textContent = selected.size ? `下载所选（${selected.size}）` : '下载所选';
    }

    function renderList() {
      if (!visible.length) {
        listEl.innerHTML = '<div class="ncmd-empty">没有匹配的歌曲</div>';
        return;
      }
      listEl.innerHTML = visible.map((song, i) => {
        const queued = queuedIds.has(song.id);
        const checked = selected.has(song.id);
        const sub = [song.artists.join(' / ') || '未知歌手', song.album.name].filter(Boolean).join(' · ');
        return `<label class="ncmd-row${checked ? ' sel' : ''}${queued ? ' off' : ''}" data-i="${i}">
          <input type="checkbox"${checked ? ' checked' : ''}${queued ? ' disabled' : ''}>
          <span class="idx">${songs.indexOf(song) + 1}</span>
          <span class="txt"><b>${escapeHTML(song.name)}</b><small>${escapeHTML(sub)}${queued ? ' · 已在队列' : ''}</small></span>
          <span class="dur">${formatDuration(song.duration)}</span>
        </label>`;
      }).join('');
    }

    function syncRows() {
      listEl.querySelectorAll('.ncmd-row').forEach(row => {
        const song = visible[Number(row.dataset.i)];
        const on = selected.has(song.id);
        row.classList.toggle('sel', on);
        row.querySelector('input').checked = on;
      });
      updateCount();
    }

    listEl.addEventListener('click', event => {
      const box = event.target.closest('input[type="checkbox"]');
      if (!box || box.disabled) return;
      const index = Number(box.closest('.ncmd-row').dataset.i);
      const apply = (song, on) => {
        if (!selectable(song)) return;
        on ? selected.add(song.id) : selected.delete(song.id);
      };
      if (event.shiftKey && lastIndex !== null) {
        const [from, to] = [Math.min(lastIndex, index), Math.max(lastIndex, index)];
        for (let i = from; i <= to; i++) apply(visible[i], box.checked);
      } else {
        apply(visible[index], box.checked);
      }
      lastIndex = index;
      syncRows();
    });

    filterEl.addEventListener('input', () => {
      const keyword = filterEl.value.trim().toLowerCase();
      visible = keyword
        ? songs.filter(song => `${song.name} ${song.artists.join(' ')} ${song.album.name}`.toLowerCase().includes(keyword))
        : songs;
      lastIndex = null;
      renderList();
      updateCount();
    });

    overlay.addEventListener('click', event => {
      const act = event.target.closest('[data-act]')?.dataset.act;
      if (event.target === overlay || act === 'close') { closePicker(); return; }
      if (act === 'all') visible.filter(selectable).forEach(song => selected.add(song.id));
      else if (act === 'invert') visible.filter(selectable).forEach(song => selected.has(song.id) ? selected.delete(song.id) : selected.add(song.id));
      else if (act === 'none') visible.forEach(song => selected.delete(song.id));
      else return;
      syncRows();
    });

    goBtn.onclick = () => {
      const chosen = songs.filter(song => selected.has(song.id));
      if (!chosen.length) return;
      closePicker();
      enqueue(chosen);
      if (!document.getElementById('ncmd-panel')) togglePanel();
    };

    renderList();
    updateCount();
  }

  // ------------------------------
  // 启动与路由监听
  // ------------------------------
  function onRouteChange() {
    const routeKey = `${location.pathname}${location.hash}`;
    if (routeKey === state.lastRoute) return;
    state.lastRoute = routeKey;
    log('路由变化：', routeKey);
    ensureUI();
  }

  function init() {
    ensureUI();
    onRouteChange();
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);
    setInterval(onRouteChange, 1200);
    log(`已启动 v${VERSION}`, { settings: state.settings });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
