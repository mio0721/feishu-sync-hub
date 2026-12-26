const { setIcon, Menu, Plugin, PluginSettingTab, Setting, SecretComponent, Notice, Modal, requestUrl, normalizePath } = require('obsidian');
const { createHash } = require('crypto');
const zlib = require('zlib');

const API = 'https://open.feishu.cn/open-apis';
const ACCOUNTS_API = 'https://accounts.feishu.cn';
const QUICK_SCOPES = ['wiki:wiki:readonly', 'docx:document:readonly', 'drive:drive:readonly', 'drive:export:readonly', 'sheets:spreadsheet:readonly', 'board:whiteboard:node:read'];
const QUICK_WRITE_SCOPES = ['wiki:wiki', 'docx:document', 'drive:drive', 'drive:export:readonly', 'sheets:spreadsheet:readonly', 'board:whiteboard:node:read'];
function scopesForMode(permissionMode) {
  return permissionMode === 'readwrite' ? QUICK_WRITE_SCOPES : QUICK_SCOPES;
}
function hasWriteScopes(scopeStr) {
  const tokens = String(scopeStr || '').trim().split(/\s+/).filter(Boolean);
  return tokens.includes('wiki:wiki') && tokens.includes('docx:document');
}
const QUICK_SECRET_IDS = {
  appSecret: 'fws-quick-app-secret',
  userToken: 'fws-quick-user-token',
  refreshToken: 'fws-quick-refresh-token'
};
const ACCOUNT_SECRET_SUFFIX = {
  appSecret: 'app-secret',
  userToken: 'user-token',
  refreshToken: 'refresh-token'
};
function accountSecretId(accountId, kind) {
  const suffix = ACCOUNT_SECRET_SUFFIX[kind] || String(kind || 'secret').toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const hash = digest(String(accountId || '')).slice(0, 12);
  return 'fws-acct-' + hash + '-' + suffix;
}
const DEFAULTS = { authMode: '', quickAuth: null, accounts: [], activeAccountId: '', sharedQuickAppId: '', appId: '', secretId: '', spaceId: '', spaceName: '', destDir: '', spaces: [], importedHashes: {}, importedNodes: {}, remoteTimes: {}, accountStates: {}, conflictPolicy: 'protect', pushConflictPolicy: 'protect', dirLayout: 'flat', spaceActionMode: 'download', maxAssetMB: 25, slideExportTimeoutSec: 90, fastSkip: true, autoSync: false, syncIntervalMin: 30, syncOnStartup: false, lastSyncTime: 0 };
async function runPool(items, limit, worker) {
  const list = Array.from(items || []);
  if (!list.length) return;
  let idx = 0, fatal = null;
  const n = Math.min(Math.max(1, limit || 1), list.length);
  await Promise.all(Array.from({ length: n }, async () => {
    while (!fatal) {
      const i = idx++;
      if (i >= list.length) break;
      try {
        await worker(list[i], i);
      } catch (e) {
        fatal = e;
        break;
      }
    }
  }));
  if (fatal) throw fatal;
}
function digest(s) { return createHash('sha256').update(s, 'utf8').digest('hex'); }
function encodeAddons(scopes) {
  const json = JSON.stringify({ preset: false, scopes: { user: scopes } });
  return zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function getAccountAuthStatus(acct, plugin) {
  if (!acct || !acct.appId) return { state: 'disconnected', dot: '⚪', label: '⚪ 未连接', desc: '尚未连接飞书账号' };
  if (plugin?.refreshingAccountId === acct.id) return { state: 'refreshing', dot: '🟡', label: '🟡 正在续期', desc: '正在自动刷新飞书访问凭证…' };
  const hasToken = Boolean(plugin?.getAccountSecret?.(acct.id, 'userToken'));
  const hasRefresh = Boolean(plugin?.getAccountSecret?.(acct.id, 'refreshToken'));
  if (!hasToken) return { state: 'expired', dot: '🔴', label: '🔴 授权失效，请重新连接', desc: '登录凭据缺失，请点击重新授权' };
  const now = Date.now();
  const accessExpired = !acct.expiresAt || now >= acct.expiresAt;
  const refreshExpired = !hasRefresh || (acct.refreshExpiresAt > 0 && now >= acct.refreshExpiresAt);
  if (accessExpired && refreshExpired) {
    return { state: 'expired', dot: '🔴', label: '🔴 授权失效，请重新连接', desc: '登录凭证已过期，请点击重新授权' };
  }
  const name = acct.userName || '飞书用户';
  return { state: 'connected', dot: '🟢', label: '🟢 已连接', desc: name + ' · 用户身份 · 自动续期' };
}
function getQuickAuthStatus(s, plugin) {
  const acct = plugin?.getActiveAccount ? plugin.getActiveAccount() : s?.quickAuth;
  return getAccountAuthStatus(acct, plugin);
}

function safeName(s) {
  let n = String(s || '未命名').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 80);
  if (!n || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(n)) n = '_' + n;
  return n;
}
function validId(s) { if (!/^[A-Za-z0-9_-]+$/.test(s || '')) throw Error('飞书返回了无效标识'); return s; }
function link(label,url,warnings) {
  if (!/^https?:\/\//i.test(url)) {
    try { url=decodeURIComponent(url); } catch {}
  }
  if (!/^https?:\/\/[^\s<>]+$/i.test(url)) { warnings.push('已略过异常链接'); return label; }
  return '['+label.replace(/[[\]]/g,'\\$&')+'](<'+url+'>)';
}
function resolveWikiLink(mention, docMap) {
  if (!docMap || !mention) return null;
  const candidates = [];
  if (mention.token) candidates.push(mention.token);
  const m = String(mention.url || '').match(/\/(?:wiki|docx|docs|file)\/([A-Za-z0-9_-]+)/i);
  if (m) candidates.push(m[1]);
  for (const k of candidates) {
    if (docMap.has(k)) return docMap.get(k);
  }
  return null;
}
function rich(elements, warnings, docMap) {
  return (elements || []).map(e => {
    if (e.mention_doc) {
      const title = (e.mention_doc.title || '文档').trim() || '文档';
      const target = resolveWikiLink(e.mention_doc, docMap);
      if (target) {
        const safeAlias = title.replace(/[\[\]|]/g, '_');
        return '[[' + target + '|' + safeAlias + ']]';
      }
      return link(title, e.mention_doc.url || '', warnings);
    }
    if (e.mention_user) return '@'+(e.mention_user.name||e.mention_user.user_id||'用户');
    if (e.equation && e.equation.content?.trim()) return '$' + (e.equation.content || '').trim() + '$';
    if (e.text_run) {
      const run = e.text_run, st = run.text_element_style || {};
      let v = run.content || '';
      if (st.inline_code) { const m = v.match(/`+/g) || []; const fence = '`'.repeat(Math.max(0, ...m.map(x => x.length)) + 1); v = fence + v + fence; }
      if (st.bold) v = '**' + v + '**';
      if (st.italic) v = '*' + v + '*';
      if (st.strikethrough) v = '~~' + v + '~~';
      if (st.link && st.link.url) v = link(v,st.link.url,warnings);
      return v;
    }
    warnings.push('未支持的行内元素：' + Object.keys(e).join(','));
    return '[未转换的行内内容]';
  }).join('');
}
async function readSheet(api,sheet,media) {
  const raw=String(sheet.token||'');
  const sep=raw.lastIndexOf('_');
  const book=validId(sep===-1?raw:raw.slice(0,sep));
  const tab=(sep===-1?'':raw.slice(sep+1))||sheet.sheet_id;
  const {sheets}=await api.get('/sheets/v3/spreadsheets/'+book+'/sheets/query');
  const meta=tab?sheets?.find(x=>x.sheet_id===tab):sheets?.length===1?sheets[0]:null;
  if(!meta) throw Error('无法唯一确定工作表');
  const id=validId(meta.sheet_id), grid=meta.grid_properties;
  const rows=grid?.row_count, cols=grid?.column_count;
  if(!Number.isInteger(rows)||!Number.isInteger(cols)||rows<1||cols<1||cols>100||rows>10000||rows*cols>300000)
    throw Error('工作表尺寸未知或超出读取上限');
  let end='';
  for(let i=cols;i;i=Math.floor((i-1)/26)) end=String.fromCharCode(65+(i-1)%26)+end;
  const data=[];
  function escapeCellText(s){
    return String(s).replace(/\\/g,'\\\\').replace(/\|/g,'\\|').replace(/</g,'&lt;').replace(/\r?\n/g,'<br>').replace(/([*~\x60\[\]])/g,'\\$1');
  }
  function cell(v){
    if(v==null) return '';
    if(Array.isArray(v)) {
      const items=v.map(cell);
      if(items.some(x=>typeof x!=='string')) throw Error('暂不支持图文混合单元格');
      return items.join('');
    }
    if(typeof v==='object'){
      if(v.fileToken && ['embed-image','image'].includes(v.type)){
        const token=validId(v.fileToken);
        media.push({image:{token}});
        return {token};
      }
      if(typeof v.text==='string') return escapeCellText(v.text);
      throw Error('单元格包含无法转换的对象');
    }
    return escapeCellText(v);
  }
  for(let start=1;start<=rows;start+=500){
    const range=id+'!A'+start+':'+end+Math.min(rows,start+499);
    const d=await api.get('/sheets/v2/spreadsheets/'+book+'/values/'+range,{valueRenderOption:'FormattedValue',dateTimeRenderOption:'FormattedString'});
    if(!d.valueRange || !('values' in d.valueRange)) throw Error('工作表数据不完整');
    for(const [i,row] of (d.valueRange.values||[]).entries()){
      data[start-1+i]=(row||[]).map(v=>Array.isArray(v)&&v.length===1?cell(v[0]):cell(v));
    }
  }
  let width=0,height=0;
  data.forEach((row,i)=>row.forEach((v,j)=>{if(v!==''){height=i+1;width=Math.max(width,j+1);}}));
  if(!width) throw Error('工作表没有可读取的单元格');
  return (images,warnings)=>{
    const lines=[];
    for(let i=0;i<height;i++){
      lines.push('| '+Array.from({length:width},(_,j)=>{
        const v=data[i]?.[j]??'';
        if(typeof v==='string') return v;
        if(images[v.token]) return '![图片]('+images[v.token]+')';
        warnings.push('电子表格图片读取失败');return '[图片未下载]';
      }).join(' | ')+' |');
      if(!i) lines.push('| '+Array(width).fill('---').join(' | ')+' |');
    }
    return lines.join('\n')+'\n\n';
  };
}
const CODE_LANG={2:'abap',3:'ada',4:'apache',5:'apex',6:'assembly',7:'bash',8:'csharp',9:'cpp',10:'c',11:'cobol',12:'css',13:'coffeescript',14:'d',15:'dart',16:'delphi',17:'django',18:'dockerfile',19:'erlang',20:'fortran',21:'foxpro',22:'go',23:'groovy',24:'html',25:'htmlbars',26:'http',27:'haskell',28:'json',29:'java',30:'javascript',31:'julia',32:'kotlin',33:'latex',34:'lisp',35:'logo',36:'lua',37:'matlab',38:'makefile',39:'markdown',40:'nginx',41:'objectivec',42:'openedgeabl',43:'php',44:'perl',45:'postscript',46:'powershell',47:'prolog',48:'protobuf',49:'python',50:'r',51:'rpg',52:'ruby',53:'rust',54:'sas',55:'scss',56:'sql',57:'scala',58:'scheme',59:'scratch',60:'shell',61:'swift',62:'thrift',63:'typescript',64:'vbscript',65:'vb',66:'xml',67:'yaml',68:'cmake',69:'diff',70:'gherkin',71:'graphql',72:'glsl',73:'properties',74:'solidity',75:'toml'};
function normalizeFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]{1,4000}?)\n---(\n|$)/);
  if (!m) return text;
  const rawLines = m[1].split('\n').filter(l => l.trim() !== '');
  if (!rawLines.length || !rawLines.some(l => /^[A-Za-z0-9_\u4e00-\u9fa5-]+\s*:/.test(l.trim()))) return text;
  const out = [];
  let inList = false, unindented = false;
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (/^-\s+/.test(trimmed)) {
      out.push((inList ? '  ' : '') + trimmed);
      inList = true; unindented = false;
    } else if (/^\s+/.test(line) && (inList || unindented) && /^[A-Za-z0-9_\u4e00-\u9fa5-]+\s*:/.test(trimmed)) {
      out.push(trimmed);
      inList = /^[A-Za-z0-9_\u4e00-\u9fa5-]+\s*:\s*$/.test(trimmed);
      unindented = !inList;
    } else {
      out.push(line);
      inList = /^[A-Za-z0-9_\u4e00-\u9fa5-]+\s*:\s*$/.test(trimmed);
      unindented = false;
    }
  }
  const rest = text.slice(m[0].length).replace(/^\n+/, '');
  return '---\n' + out.join('\n') + '\n---\n\n' + rest;
}
function render(blocks, root, imageMap = {}, docMap = null, mediaErrors = {}) {
  const map = new Map(blocks.map(x => [x.block_id, x])), visited = new Set(), warnings = [];
  function walk(id, depth = 0) {
    if (visited.has(id)) { warnings.push('重复内容块 ' + id); return ''; }
    visited.add(id);
    const b = map.get(id);
    if (!b) { warnings.push('缺失内容块 ' + id); return '[缺失内容块]\n\n'; }
    const kids = b.children || [];
    if (b.block_type === 1) return kids.map(k => walk(k, depth)).join('');
    const key = ['text', ...Array.from({length:9}, (_,i)=>'heading'+(i+1)), 'bullet','ordered','todo','code','quote'].find(k => b[k]);
    if (key) {
      const els=b[key].elements||[];
      const visible=els.filter(e=>!e.text_run || e.text_run.content?.trim());
      let s = (key==='code' ? els.map(e=>e.text_run?.content??rich([e],warnings,docMap)).join('') :
        key==='text' && visible.length===1 && visible[0].equation?.content?.trim() ?
        '$$\n'+visible[0].equation.content.trim()+'\n$$' : rich(els, warnings, docMap)).replace(/\n+$/, '');
      if (key.startsWith('heading')) s = '#'.repeat(Math.min(6,Number(key.slice(7)))) + ' ' + s;
      else if (key === 'bullet') s = '    '.repeat(depth) + '- ' + s;
      else if (key === 'ordered') s = '    '.repeat(depth) + '1. ' + s;
      else if (key === 'todo') s = '    '.repeat(depth) + ((b[key].style || {}).done ? '- [x] ' : '- [ ] ') + s;
      else if (key === 'quote') s = '> ' + s.replace(/\n/g, '\n> ');
      else if (key === 'code') { const lang = CODE_LANG[b[key].style?.language] || ''; const fence = '`'.repeat(Math.max(3, ...((s.match(/`+/g)||[]).map(x=>x.length+1)))); s = fence + lang + '\n' + s + '\n' + fence; }
      const nested=kids.map(k=>walk(k,0)).join('');
      if (key === 'text' && !s.trim() && !nested) return '';
      if (['bullet','ordered','todo'].includes(key)) {
        const sub = nested.trimEnd();
        return s.replace(/\n/g,'\n    ') + '\n' + (sub ? sub.replace(/^(?=.)/gm,'    ') + '\n' : '');
      }
      return s+'\n\n'+nested;
    }
    if(b.sheet || b.block_type===30){
      if(b.sheetText) return b.sheetText(imageMap,warnings);
      warnings.push('电子表格未转换 · '+(b.sheetError||'缺少工作表标识'));
      return '[电子表格未转换，请查看飞书原文]\n\n';
    }
    if (b.table && b.table.property) {
      const prop=b.table.property, cols=prop.column_size, rows=prop.row_size;
      const cells=b.table.cells?.length ? b.table.cells : kids;
      const mergeInfo=prop.merge_info || [];
      const merged=mergeInfo.some(m => (m?.row_span || 1)>1 || (m?.col_span || 1)>1);
      if (Number.isInteger(cols) && Number.isInteger(rows) && cols>0 && rows>0 && cells.length===rows*cols) {
        if (!merged) {
          const values=cells.map(cid=>walk(cid,depth).trim().replace(/\|/g,'\\|').replace(/\n+/g,'<br>'));
          const lines=[];
          for(let i=0;i<rows;i++) {
            lines.push('| '+values.slice(i*cols,(i+1)*cols).join(' | ')+' |');
            if(i===0) lines.push('| '+Array(cols).fill('---').join(' | ')+' |');
          }
          if (!prop.header_row) {
            const divider=lines.splice(1,1)[0];
            lines.unshift('| '+Array(cols).fill(' ').join(' | ')+' |',divider);
          }
          return lines.join('\n')+'\n\n';
        }
        // Merged cells -> HTML table with rowspan / colspan (natively rendered by Obsidian)
        const covered=new Set();
        const escHtml=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\n+/g,'<br>');
        const html=['<table>'];
        for(let r=0;r<rows;r++) {
          html.push('  <tr>');
          for(let c=0;c<cols;c++) {
            const idx=r*cols+c;
            const raw=walk(cells[idx],depth).trim();
            if(covered.has(idx)) continue;
            const mi=mergeInfo[idx]||{};
            const rs=Math.max(1,Number(mi.row_span)||1);
            const cs=Math.max(1,Number(mi.col_span)||1);
            for(let dr=0;dr<rs;dr++) for(let dc=0;dc<cs;dc++) if(dr||dc) covered.add((r+dr)*cols+(c+dc));
            const tag=(r===0 && prop.header_row)?'th':'td';
            const attrs=(rs>1?' rowspan="'+rs+'"':'')+(cs>1?' colspan="'+cs+'"':'');
            html.push('    <'+tag+attrs+'>'+escHtml(raw)+'</'+tag+'>');
          }
          html.push('  </tr>');
        }
        html.push('</table>');
        return html.join('\n')+'\n\n';
      }
      warnings.push('复杂或合并表格未能完整转换：'+id);
      return '[复杂表格：请查看飞书原文]\n\n'+cells.map(k=>walk(k,depth)).join('');
    }
    if (b.callout || b.quote_container) {
      const body=kids.map(k=>walk(k,0)).join('').trim();
      return (b.callout?'> [!note]\n':'')+'> '+body.replace(/\n/g,'\n> ')+'\n\n';
    }
    if (b.table_cell || (b.view && kids.length) || b.grid_column || b.grid) return kids.map(k=>walk(k,depth)).join('');
    if (b.block_type === 22) return '---\n\n';
    if (b.file) {
      const path=imageMap[b.file.token];
      if (path) return '[附件 '+safeName(b.file.name).replace(/[[\]]/g,'_')+']('+path+')\n\n';
      const reason=mediaErrors[b.file.token];
      warnings.push('附件未下载 '+safeName(b.file.name)+(reason?'（'+reason+'）':'')); return '[附件未下载]\n\n';
    }
    if (b.image && b.image.token) {
      if (imageMap[b.image.token]) return '![' + '飞书图片' + '](' + imageMap[b.image.token] + ')\n\n';
      const reason=mediaErrors[b.image.token];
      warnings.push('图片未下载：' + b.image.token+(reason?'（'+reason+'）':'')); return '[图片未下载]\n\n';
    }
    if (b.board || b.block_type === 43) {
      const key = b.board?.token ? 'board:' + b.board.token : '';
      if (key && imageMap[key]) return '![飞书画板](' + imageMap[key] + ')\n\n';
      const reason=key?mediaErrors[key]:'';
      warnings.push('飞书画板未导出（' + (reason || id) + '）'); return '[飞书画板：请查看飞书原文]\n\n';
    }
    warnings.push('未支持内容块类型 ' + b.block_type + '（' + id + '）');
    return '[未转换的飞书内容块：' + b.block_type + ']\n\n' + kids.map(k => walk(k, depth)).join('');
  }
  if (!map.has(root)) throw Error('飞书未返回文档根块');
  const text=normalizeFrontmatter(walk(root));
  if (visited.size!==blocks.length) warnings.push('存在未遍历或重复的内容块，请对照原文');
  return { text, warnings };
}

let _writeChain = Promise.resolve();
let _lastWriteTs = 0;
async function paceWrite(minGapMs = 260) {
  const prev = _writeChain;
  let release;
  _writeChain = new Promise(r => { release = r; });
  await prev;
  try {
    const wait = _lastWriteTs + minGapMs - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    _lastWriteTs = Date.now();
  } finally {
    release();
  }
}
async function feishuRequest(opts, maxRetries = 5) {
  const isWrite = opts.method && opts.method !== 'GET';
  for (let i = 0; ; i++) {
    if (isWrite) await paceWrite();
    const r = await requestUrl({ ...opts, throw: false });
    // For write requests, only retry explicit rate-limit / lock errors where the server rejected the write before committing.
    // Never auto-retry 5xx on POST/PATCH since the server may have already committed the write.
    let rateLimited = r.status === 429 || (!isWrite && [500, 502, 503, 504].includes(r.status));
    if (!rateLimited && (r.status === 400 || (!isWrite && r.status === 500))) {
      try {
        const code = r.json?.code;
        if (code === 99991400 || code === 131009) rateLimited = true;
      } catch (_) {}
    }
    if (i >= maxRetries || !rateLimited) return r;
    const baseMs = Math.min(5000, Math.round(700 * Math.pow(1.8, i)));
    const jitter = Math.floor(Math.random() * 250);
    await new Promise(resolve => setTimeout(resolve, baseMs + jitter));
  }
}
async function readRequest(opts) {
  return feishuRequest(opts, 4);
}
async function trimBoardImage(bytes, mime = 'image/png') {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return bytes;
  let url = '';
  try {
    const blob = new Blob([bytes], { type: mime || 'image/png' });
    url = URL.createObjectURL(blob);
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (!w || !h) return bytes;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    const margin = Math.min(16, Math.floor(Math.min(w, h) / 10));
    const bi = (margin * w + margin) * 4;
    const bgA = data[bi + 3], bgR = bgA > 10 ? data[bi] : 255, bgG = bgA > 10 ? data[bi + 1] : 255, bgB = bgA > 10 ? data[bi + 2] : 255;
    const isContent = (x, y) => {
      const i = (y * w + x) * 4;
      return data[i + 3] > 10 && (Math.abs(data[i] - bgR) + Math.abs(data[i + 1] - bgG) + Math.abs(data[i + 2] - bgB) > 30);
    };
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = margin; y < h - margin; y++) {
      let rowHits = 0;
      for (let x = margin; x < w - margin; x++) {
        if (isContent(x, y)) {
          rowHits++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
      if (rowHits >= 3) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX || maxY < minY) return bytes;
    const pad = 28;
    const sx = Math.max(0, minX - pad), sy = Math.max(0, minY - pad);
    const sw = Math.min(w - sx, maxX - minX + 1 + pad * 2);
    const sh = Math.min(h - sy, maxY - minY + 1 + pad * 2);
    if (sw >= w * 0.96 && sh >= h * 0.96) return bytes;
    const out = document.createElement('canvas'); out.width = sw; out.height = sh;
    out.getContext('2d').drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
    const outBlob = await new Promise(resolve => out.toBlob(resolve, 'image/png'));
    return outBlob ? await outBlob.arrayBuffer() : bytes;
  } catch { return bytes; } finally { if (url) URL.revokeObjectURL(url); }
}
const LIMIT=25*1024*1024;
class Api {
  constructor(token) { this.token = token; }
  static async auth(id, secret) {
    const r = await requestUrl({url: API + '/auth/v3/tenant_access_token/internal', method:'POST', contentType:'application/json', body:JSON.stringify({app_id:id,app_secret:secret}), throw:false});
    const data = safeResponse(r, '获取应用凭证');
    if (!data.tenant_access_token) throw Error('获取应用凭证失败：响应缺少访问凭证');
    return new Api(data.tenant_access_token);
  }
  async get(path, params = {}) {
    const q = new URLSearchParams(params).toString();
    const r = await readRequest({url:API + path + (q ? '?' + q : ''), headers:{Authorization:'Bearer '+this.token}, throw:false});
    return safeResponse(r, '读取知识库').data || {};
  }
  async pages(path, params = {}) {
    const seen=new Set(); let result = [], page;
    do {
      const d = await this.get(path, {...params,page_size:'50',...(page ? {page_token:page} : {})});
      result.push(...(d.items || []));
      if (!d.has_more) break;
      if (!d.page_token || seen.has(d.page_token)) throw Error('飞书分页异常');
      page = d.page_token; seen.add(page);
    } while (true);
    return result;
  }
  async post(path, payload = {}) {
    const r = await feishuRequest({
      url: API + path,
      method: 'POST',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + this.token },
      body: JSON.stringify(payload),
      throw: false
    });
    return safeResponse(r, '写入飞书').data || {};
  }
  async patch(path, payload = {}) {
    const r = await feishuRequest({
      url: API + path,
      method: 'PATCH',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + this.token },
      body: JSON.stringify(payload),
      throw: false
    });
    return safeResponse(r, '更新飞书内容').data || {};
  }
  async del(path, payload = {}) {
    const r = await feishuRequest({
      url: API + path,
      method: 'DELETE',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + this.token },
      body: JSON.stringify(payload),
      throw: false
    });
    return safeResponse(r, '清理飞书残缺块').data || {};
  }
  async uploadDocxImage(imageBlockId, fileName, bytes) {
    const boundary = '----fws' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const enc = (s) => Buffer.from(s, 'utf8');
    const parts = [];
    const addField = (k, v) => {
      parts.push(enc('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n'));
    };
    addField('file_name', fileName);
    addField('parent_type', 'docx_image');
    addField('parent_node', validId(imageBlockId));
    addField('size', String(bytes.byteLength));
    parts.push(enc('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + fileName.replace(/"/g, '_') + '"\r\nContent-Type: application/octet-stream\r\n\r\n'));
    parts.push(Buffer.from(bytes));
    parts.push(enc('\r\n--' + boundary + '--\r\n'));
    const bodyBuf = Buffer.concat(parts);
    const bodyAb = bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength);
    const r = await feishuRequest({
      url: API + '/drive/v1/medias/upload_all',
      method: 'POST',
      contentType: 'multipart/form-data; boundary=' + boundary,
      headers: { Authorization: 'Bearer ' + this.token },
      body: bodyAb,
      throw: false
    });
    const data = safeResponse(r, '上传图片').data || {};
    if (!data.file_token) throw Error('上传图片未返回 file_token');
    return data.file_token;
  }
  async media(token,file,limit=LIMIT) {
    const r = await readRequest({url:API+'/drive/v1/medias/'+validId(token)+'/download',headers:{Authorization:'Bearer '+this.token}});
    if(r.status!==200) throw Error('素材 HTTP '+r.status);
    const type=(r.headers?.['content-type']||r.headers?.['Content-Type']||'').split(';')[0].toLowerCase();
    const bytes=r.arrayBuffer;
    if (!bytes?.byteLength || bytes.byteLength>limit || /json|html/.test(type)) throw Error('素材为空、异常或超过 '+Math.round(limit/1024/1024)+' MiB');
    let ext={'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp'}[type];
    if(file) ext=/\.(pdf|txt|csv|xlsx|docx|pptx|zip|mp3|mp4|wav|m4a|png|jpe?g|gif|webp)$/i.exec(file.name)?.[1].toLowerCase();
    if(!ext) throw Error('不支持的素材格式');
    return {bytes,ext};
  }
  async file(token,name,limit=LIMIT) {
    const r = await readRequest({url:API+'/drive/v1/files/'+validId(token)+'/download',headers:{Authorization:'Bearer '+this.token}});
    if(r.status!==200) throw Error('文件 HTTP '+r.status);
    const type=(r.headers?.['content-type']||r.headers?.['Content-Type']||'').split(';')[0].toLowerCase();
    const bytes=r.arrayBuffer;
    if (!bytes?.byteLength || bytes.byteLength>limit || /json|html/.test(type)) throw Error('文件为空、异常或超过 '+Math.round(limit/1024/1024)+' MiB');
    let ext=/\.(pdf|txt|csv|xlsx|docx|pptx|zip|mp3|mp4|wav|m4a|png|jpe?g|gif|webp)$/i.exec(name||'')?.[1].toLowerCase();
    if(!ext) ext={'application/pdf':'pdf','text/plain':'txt','text/csv':'csv','application/zip':'zip','image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','audio/mpeg':'mp3','video/mp4':'mp4'}[type];
    if(!ext) throw Error('不支持的文件格式');
    return {bytes,ext};
  }
  async exportSlide(token, ext = 'pdf', limit = LIMIT, timeoutSec = 90) {
    const safeTok = validId(token);
    const created = await this.post('/drive/v1/export_tasks', { file_extension: ext, token: safeTok, type: 'slides' });
    const ticket = created?.ticket;
    if (!ticket) throw Error('创建幻灯片导出任务失败：未返回 ticket');
    const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 90) * 1000;
    let fileToken = '';
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 2000));
      const d = await this.get('/drive/v1/export_tasks/' + validId(ticket), { token: safeTok });
      const res = d?.result || d || {};
      if (res.job_status === 0 && res.file_token) { fileToken = res.file_token; break; }
      if (res.job_status >= 3) throw Error('幻灯片导出失败（状态 ' + res.job_status + (res.job_error_msg ? '：' + res.job_error_msg : '') + '）');
    }
    if (!fileToken) throw Error('导出超时（重新同步可能成功，或在设置中调大「导出任务超时」）');
    const r = await readRequest({ url: API + '/drive/v1/export_tasks/file/' + validId(fileToken) + '/download', headers: { Authorization: 'Bearer ' + this.token } });
    if (r.status !== 200) throw Error('幻灯片下载 HTTP ' + r.status);
    const bytes = r.arrayBuffer;
    if (!bytes?.byteLength || bytes.byteLength > limit) throw Error('导出文件为空或超过 ' + Math.round(limit / 1024 / 1024) + ' MiB');
    return { bytes, ext };
  }
  async boardImage(token,limit=LIMIT) {
    const r = await readRequest({url:API+'/board/v1/whiteboards/'+validId(token)+'/download_as_image',headers:{Authorization:'Bearer '+this.token}});
    if(r.status!==200) throw Error('画板导出 HTTP '+r.status+(r.status===403?'（请确认已开通 board:whiteboard:node:read 权限）':''));
    const type=(r.headers?.['content-type']||r.headers?.['Content-Type']||'').split(';')[0].toLowerCase();
    const bytes=r.arrayBuffer;
    if (!bytes?.byteLength || bytes.byteLength>limit || /json|html/.test(type)) throw Error('画板图片为空、异常或超过 '+Math.round(limit/1024/1024)+' MiB');
    const ext={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[type]||'png';
    const trimmed = await trimBoardImage(bytes, type || 'image/png');
    return {bytes:trimmed,ext:trimmed!==bytes?'png':ext};
  }
}

function safeResponse(response, stage) {
  let data;
  try { data = response.json; } catch (_) {
    if (response.status === 429) throw Error(stage+'失败（触发飞书接口限流 HTTP 429，退避重试后仍受限，请稍后再试）');
    throw Error(stage+'失败（HTTP '+response.status+'，响应不是 JSON）');
  }
  if (!data || response.status >= 400 || data.code !== 0) {
    const code = data && Number.isInteger(data.code) ? String(data.code) : '未知';
    const candidate = data && data.error && data.error.log_id;
    const logId = typeof candidate === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(candidate) ? '，日志ID '+candidate : '';
    throw Error(stage+'失败（HTTP '+response.status+'，飞书错误码 '+code+logId+'）');
  }
  return data;
}

function formatReportTime(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}
function formatDisplayTime(ts) {
  if (!ts || !Number.isFinite(ts)) return '尚未同步';
  const d = new Date(ts), pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function extractSpaceId(input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  const m = s.match(/(?:space_id=|\/spaces?\/|\/wiki\/settings\/)([A-Za-z0-9_-]+)/i);
  return m ? m[1] : '';
}
function groupIssues(list) {
  const groups = new Map();
  const order = [];
  for (const raw of list || []) {
    const clean = String(raw || '').replace(/\n/g, ' ').trim();
    if (!clean) continue;
    const idx = clean.indexOf('：');
    let head = '', body = clean;
    if (idx > 0 && idx < 160) {
      head = clean.slice(0, idx).trim();
      body = clean.slice(idx + 1).trim();
    }
    const key = head || '__general__';
    if (!groups.has(key)) {
      groups.set(key, { head, items: [] });
      order.push(key);
    }
    groups.get(key).items.push(body);
  }
  return order.map(k => groups.get(k));
}
function formatReportMarkdown(heading, list) {
  const blocks = ['# ' + heading];
  for (const g of groupIssues(list)) {
    if (g.head) blocks.push('##### ' + g.head + '\n' + g.items.map(x => '- ' + x).join('\n'));
    else blocks.push(g.items.map(x => '- ' + x).join('\n'));
  }
  return blocks.join('\n\n') + '\n';
}
class ResultModal extends Modal {
  constructor(app, info) { super(app); this.info=info; }
  onOpen() {
    const el=this.contentEl; el.empty();
    const {title,dirs,subtitle,stats,conflicts,issues,items,report,onResolve}=this.info;
    el.createEl('h2',{text:title,attr:{style:'margin:0 0 8px;font-size:20px;'}});
    if(subtitle) el.createEl('p',{text:subtitle,attr:{style:'color:var(--text-muted);margin:0 0 10px;font-size:13px;'}});
    if(dirs?.length) {
      const row=el.createDiv({attr:{style:'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:14px;'}});
      row.createEl('span',{text:'目标目录',attr:{style:'font-size:12px;color:var(--text-muted);margin-right:2px;'}});
      for(const d of dirs) {
        row.createEl('span',{text:d,attr:{style:'font-size:12px;padding:2px 8px;border-radius:999px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);'}});
      }
    }
    if(stats?.length) {
      const bar=el.createDiv({attr:{style:'display:grid;grid-template-columns:repeat('+Math.min(4,stats.length)+',1fr);gap:10px;margin:12px 0 16px;'}});
      for(const s of stats) {
        const card=bar.createDiv({attr:{style:'padding:10px 8px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);text-align:center;'}});
        const color=s.tone==='error'?'color:var(--text-error);':s.tone==='ok'?'color:var(--text-success);':s.tone==='accent'?'color:var(--text-accent);':'';
        card.createEl('div',{text:String(s.value),attr:{style:'font-size:20px;font-weight:700;line-height:1.2;'+color}});
        card.createEl('div',{text:s.label,attr:{style:'font-size:12px;color:var(--text-muted);margin-top:4px;'}});
      }
    }
    if(conflicts?.length && onResolve) {
      el.createEl('h3',{text:'版本冲突（'+conflicts.length+'）',attr:{style:'margin:14px 0 6px;font-size:13px;font-weight:600;color:var(--text-warning,var(--text-error));'}});
      const cbox=el.createDiv({attr:{style:'max-height:240px;overflow-y:auto;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);'}});
      conflicts.forEach((c,idx)=>{
        const row=cbox.createDiv({attr:{style:'padding:10px 12px;'+(idx?'border-top:1px solid var(--background-modifier-border);':'')}});
        row.createEl('div',{text:c.file,attr:{style:'font-weight:600;font-size:13px;margin-bottom:4px;word-break:break-all;'}});
        row.createEl('div',{text:'飞书修改：'+formatDisplayTime(c.remoteTime)+'   |   本地修改：'+formatDisplayTime(c.localTime),attr:{style:'font-size:12px;color:var(--text-muted);margin-bottom:8px;'}});
        const actions=row.createDiv({attr:{style:'display:flex;gap:8px;flex-wrap:wrap;align-items:center;'}});
        const status=actions.createEl('span',{text:'',attr:{style:'font-size:12px;color:var(--text-success);'}});
        const makeBtn=(label,mode,isCta)=>{
          const b=actions.createEl('button',{text:label,cls:isCta?'mod-cta':'',attr:{style:'font-size:12px;padding:3px 10px;'}});
          b.addEventListener('click',async()=>{
            actions.querySelectorAll('button').forEach(x=>{x.disabled=true;});
            try {
              const msg=await onResolve(c,mode);
              actions.empty();
              actions.createEl('span',{text:'✓ '+msg,attr:{style:'font-size:12px;color:var(--text-success);'}});
            } catch(e) {
              status.setText('失败：'+e.message);
              actions.querySelectorAll('button').forEach(x=>{x.disabled=false;});
            }
          });
          return b;
        };
        makeBtn('保留本地','local',false);
        makeBtn('使用云端','remote',true);
        makeBtn('两者都保留','both',false);
      });
    }
    const section=(heading,list,isWarn)=>{
      if(!list?.length) return;
      el.createEl('h3',{text:heading+'（'+list.length+'）',attr:{style:'margin:14px 0 6px;font-size:13px;font-weight:600;'+(isWarn?'color:var(--text-error);':'color:var(--text-normal);')}});
      const box=el.createDiv({attr:{style:'max-height:240px;overflow-y:auto;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);font-size:13px;'}});
      if (isWarn) {
        groupIssues(list).forEach((g, idx) => {
          const card = box.createDiv({ attr: { style: 'padding:9px 12px;' + (idx ? 'border-top:1px solid var(--background-modifier-border);' : '') } });
          if (g.head) {
            card.createEl('div', { text: g.head, attr: { style: 'font-weight:600;font-size:13px;margin-bottom:4px;word-break:break-all;color:var(--text-normal);' } });
          }
          for (const item of g.items) {
            card.createEl('div', { text: '• ' + item, attr: { style: 'font-size:12px;line-height:1.55;color:var(--text-muted);padding-left:6px;word-break:break-word;' } });
          }
        });
      } else {
        list.forEach((line,idx)=>{
          box.createEl('div',{text:line,attr:{style:'padding:7px 12px;line-height:1.5;word-break:break-word;'+(idx?'border-top:1px solid var(--background-modifier-border);':'')}});
        });
      }
    };
    section('需检查 / 冲突 / 警告',issues,true);
    section('文件明细',items,false);
    if(report) {
      el.createEl('div',{text:'详细报告已保存至：'+report,attr:{style:'font-size:12px;color:var(--text-muted);margin-top:12px;padding:6px 10px;border-radius:6px;background:var(--background-secondary);'}});
    }
    const footer=el.createDiv({attr:{style:'display:flex;justify-content:flex-end;margin-top:16px;'}});
    const btn=footer.createEl('button',{text:'确认',cls:'mod-cta'});
    btn.addEventListener('click',()=>this.close());
  }
  onClose(){this.contentEl.empty();}
}
async function feishuPostForm(url, params, extraHeaders = {}) {
  const r = await requestUrl({
    url,
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded',
    headers: extraHeaders,
    body: new URLSearchParams(params).toString(),
    throw: false
  });
  let data = null;
  try { data = r.json; } catch (_) {}
  return { status: r.status, data };
}
async function feishuPostJson(url, payload) {
  const r = await requestUrl({
    url,
    method: 'POST',
    contentType: 'application/json',
    body: JSON.stringify(payload),
    throw: false
  });
  let data = null;
  try { data = r.json; } catch (_) {}
  return { status: r.status, data };
}
async function beginAppRegistration(permissionMode = 'readonly') {
  const scopes = scopesForMode(permissionMode);
  const { status, data } = await feishuPostForm(ACCOUNTS_API + '/oauth/v1/app/registration', {
    action: 'begin',
    archetype: 'PersonalAgent',
    auth_method: 'client_secret',
    request_user_info: 'open_id'
  });
  if (!data || !data.device_code || !data.verification_uri_complete) {
    throw Error('发起应用创建失败（HTTP ' + status + '）' + (data?.error_description ? '：' + data.error_description : ''));
  }
  const u = new URL(data.verification_uri_complete);
  u.searchParams.set('addons', encodeAddons(scopes));
  u.searchParams.set('name', permissionMode === 'readwrite' ? 'Feishu Sync Hub (RW)' : 'Feishu Sync Hub');
  return {
    deviceCode: data.device_code,
    userCode: data.user_code || '',
    url: u.toString(),
    interval: Math.max(Number(data.interval) || 5, 3),
    expiresIn: Number(data.expires_in) || 300
  };
}
async function pollAppRegistration(deviceCode) {
  const { status, data } = await feishuPostForm(ACCOUNTS_API + '/oauth/v1/app/registration', {
    action: 'poll',
    device_code: deviceCode
  });
  if (data && data.client_id && data.client_secret) {
    return { done: true, clientId: data.client_id, clientSecret: data.client_secret, openId: data.user_info?.open_id || '' };
  }
  const err = data?.error || '';
  if (err === 'authorization_pending') return { done: false, pending: true };
  if (err === 'slow_down') return { done: false, slowDown: true };
  throw Error('应用创建未完成（HTTP ' + status + '，' + (err || '未知错误') + '）');
}
async function beginDeviceAuth(clientId, clientSecret, permissionMode = 'readonly') {
  const loginScopes = ['offline_access', ...scopesForMode(permissionMode)];
  const basic = Buffer.from(clientId + ':' + clientSecret).toString('base64');
  const { status, data } = await feishuPostForm(
    ACCOUNTS_API + '/oauth/v1/device_authorization',
    { client_id: clientId, scope: loginScopes.join(' ') },
    { Authorization: 'Basic ' + basic }
  );
  if (!data || !data.device_code || (!data.verification_uri_complete && !data.verification_uri)) {
    throw Error('发起用户授权失败（HTTP ' + status + '）' + (data?.error_description ? '：' + data.error_description : ''));
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code || '',
    url: data.verification_uri_complete || data.verification_uri,
    interval: Math.max(Number(data.interval) || 5, 3),
    expiresIn: Number(data.expires_in) || 300
  };
}
async function pollDeviceToken(clientId, clientSecret, deviceCode) {
  const { status, data } = await feishuPostJson(API + '/authen/v2/oauth/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: deviceCode,
    client_id: clientId,
    client_secret: clientSecret
  });
  if (status < 400 && data?.access_token) {
    return {
      done: true,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresIn: Number(data.expires_in) || 7200,
      refreshExpiresIn: Number(data.refresh_token_expires_in) || 0,
      scope: data.scope || ''
    };
  }
  const err = data?.error || data?.code || '';
  if (err === 'authorization_pending') return { done: false, pending: true };
  if (err === 'slow_down') return { done: false, slowDown: true };
  throw Error('用户授权未完成（HTTP ' + status + '，' + (data?.error_description || err || '未知错误') + '）');
}
async function refreshOAuthToken(clientId, clientSecret, refreshToken) {
  const { status, data } = await feishuPostJson(API + '/authen/v2/oauth/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret
  });
  if (status >= 400 || !data?.access_token) {
    throw Error('飞书登录已过期，请重新扫码连接（HTTP ' + status + '）');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    scope: data.scope,
    expiresIn: Number(data.expires_in) || 7200,
    refreshExpiresIn: Number(data.refresh_token_expires_in) || 0
  };
}
async function fetchUserProfile(accessToken) {
  try {
    const r = await requestUrl({ url: API + '/authen/v1/user_info', headers: { Authorization: 'Bearer ' + accessToken }, throw: false });
    const d = r.json;
    if (r.status < 400 && d?.code === 0 && d.data) {
      return {
        name: d.data.name || d.data.en_name || '',
        openId: d.data.open_id || d.data.user_id || ''
      };
    }
  } catch (_) {}
  return { name: '', openId: '' };
}

function makeQrDataUrl(text) {
  if (typeof _qrcodeFactory !== 'function' || !text) return '';
  try {
    const q = _qrcodeFactory(0, 'L');
    q.addData(String(text));
    q.make();
    const svg = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
  } catch (_) { return ''; }
}

function parseInlineMarkdown(line) {
  const els = [];
  const pushText = (content, style) => {
    if (!content) return;
    const run = { content };
    if (style && Object.keys(style).length) run.text_element_style = style;
    els.push({ text_run: run });
  };
  const re = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|\$[^$\n]+\$|\[[^\]]+\]\((?:<)?https?:\/\/[^)\s>]+(?:>)?\))/g;
  let last = 0, m;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) pushText(line.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('`')) {
      pushText(tok.slice(1, -1), { inline_code: true });
    } else if (tok.startsWith('**')) {
      pushText(tok.slice(2, -2), { bold: true });
    } else if (tok.startsWith('~~')) {
      pushText(tok.slice(2, -2), { strikethrough: true });
    } else if (tok.startsWith('*')) {
      pushText(tok.slice(1, -1), { italic: true });
    } else if (tok.startsWith('$')) {
      els.push({ equation: { content: tok.slice(1, -1).trim() } });
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\((?:<)?(https?:\/\/[^)\s>]+)(?:>)?\)$/);
      if (lm) pushText(lm[1], { link: { url: encodeURI(lm[2]) } });
      else pushText(tok);
    }
    last = re.lastIndex;
  }
  if (last < line.length) pushText(line.slice(last));
  return els.length ? els : [{ text_run: { content: '' } }];
}
const CODE_LANG_REV = (() => {
  const m = Object.create(null);
  for (const [id, name] of Object.entries(CODE_LANG)) m[name] = Number(id);
  m.js = 30; m.ts = 63; m.py = 49; m.sh = 7; m.yml = 67; m.md = 39; m['c++'] = 9; m['c#'] = 8; m.tex = 33; m.plaintext = 1; m.text = 1;
  return m;
})();
function parseTableRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; }
    else if (s[i] === '|') { cells.push(cur.trim()); cur = ''; }
    else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}
function isTableSeparator(line) {
  const cells = parseTableRow(line);
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}
function markdownToFeishuBlocks(md) {
  const clean = String(md || '').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n*/, '');
  const lines = clean.split('\n');
  const blocks = [];
  const rawEl = (content) => [{ text_run: { content: String(content || '') } }];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Display math block: $$ ... $$ (single-line or multi-line, centered)
    if (line.trim().startsWith('$$')) {
      const trimmed = line.trim();
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blocks.push({ block_type: 2, text: { elements: [{ equation: { content: trimmed.slice(2, -2).trim() } }], style: { align: 2 } } });
        i++; continue;
      }
      const eqLines = [];
      const afterOpen = trimmed.slice(2).trim();
      if (afterOpen) eqLines.push(afterOpen);
      i++;
      while (i < lines.length && !lines[i].trim().endsWith('$$')) { eqLines.push(lines[i]); i++; }
      if (i < lines.length) {
        const beforeClose = lines[i].trim().slice(0, -2).trim();
        if (beforeClose) eqLines.push(beforeClose);
        i++;
      }
      const eqContent = eqLines.join('\n').trim();
      if (eqContent) blocks.push({ block_type: 2, text: { elements: [{ equation: { content: eqContent } }], style: { align: 2 } } });
      continue;
    }
    // Standalone local image: ![alt](./_assets/xxx.png)
    const imgMatch = line.trim().match(/^!\[[^\]]*\]\(\.\/(_assets\/[A-Za-z0-9._-]+)\)$/);
    if (imgMatch) {
      blocks.push({ _image: { relPath: imgMatch[1] } });
      i++; continue;
    }
    const fence = line.match(/^(`{3,})(.*)$/);
    if (fence) {
      const marker = fence[1];
      const langKey = (fence[2] || '').trim().toLowerCase().split(/\s+/)[0];
      const langId = CODE_LANG_REV[langKey] || 1;
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(marker)) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++;
      blocks.push({ block_type: 14, code: { elements: rawEl(codeLines.join('\n')), style: { language: langId } } });
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push({ block_type: 22, divider: {} });
      i++; continue;
    }
    // Markdown table: header row + separator row + body rows
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && isTableSeparator(lines[i + 1])) {
      const header = parseTableRow(line);
      const rows = [];
      const hasHeader = header.some(c => c !== '');
      if (hasHeader) rows.push(header);
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const cols = Math.max(1, ...rows.map(r => r.length));
      if (rows.length > 0 && cols <= 9 && rows.length <= 100) {
        const normRows = rows.map(r => Array.from({ length: cols }, (_, idx) => (r[idx] || '').replace(/<br\s*\/?>/gi, '\n')));
        blocks.push({ _table: { rows: normRows, cols, hasHeader } });
        continue;
      }
    }
    const h = line.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      const lv = h[1].length;
      const key = 'heading' + lv;
      blocks.push({ block_type: 2 + lv, [key]: { elements: parseInlineMarkdown(h[2].trim()) } });
      i++; continue;
    }
    const q = line.match(/^>\s?(.*)$/);
    if (q) {
      blocks.push({ block_type: 15, quote: { elements: parseInlineMarkdown(q[1]) } });
      i++; continue;
    }
    const td = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (td) {
      blocks.push({ block_type: 17, todo: { elements: parseInlineMarkdown(td[2]), style: { done: td[1].toLowerCase() === 'x' } } });
      i++; continue;
    }
    const b = line.match(/^\s*[-*+]\s+(.+)$/);
    if (b) {
      blocks.push({ block_type: 12, bullet: { elements: parseInlineMarkdown(b[1]) } });
      i++; continue;
    }
    const o = line.match(/^\s*\d+\.\s+(.+)$/);
    if (o) {
      blocks.push({ block_type: 13, ordered: { elements: parseInlineMarkdown(o[1]) } });
      i++; continue;
    }
    blocks.push({ block_type: 2, text: { elements: parseInlineMarkdown(line) } });
    i++;
  }
  return blocks;
}
async function fillImage(api, vault, docId, baseDir, image, checkWrite, retry=false) {
  const path = '/docx/v1/documents/'+validId(docId)+'/blocks/'+validId(image.blockId);
  if (retry) {
    const {block} = await api.get(path);
    // Never replace an image that someone filled or edited on Feishu.
    if (!block?.image || block.image.token || block.block_id !== image.blockId) return false;
  }
  if (!/^_assets\/[A-Za-z0-9._-]+$/.test(image.relPath)) return false;
  const f = vault.getAbstractFileByPath(normalizePath((baseDir ? baseDir+'/' : '')+image.relPath));
  if (!f) return false;
  const bytes = await vault.readBinary(f);
  if (!bytes?.byteLength) return false;
  checkWrite();
  const token = await api.uploadDocxImage(image.blockId, image.relPath.split('/').pop(), bytes);
  checkWrite();
  await api.patch(path, {replace_image:{token}});
  return true;
}
async function writeFeishuBlocks(api, docId, blocks, checkWrite, onWritten, mediaCtx = null) {
  const safeDoc = validId(docId);
  const failedImages = [], pendingImages = [];
  const imageAt = async (parent, relPath) => {
    checkWrite();
    const res = await api.post('/docx/v1/documents/'+safeDoc+'/blocks/'+validId(parent)+'/children', {
      children:[{block_type:27,image:{}}]
    });
    const blockId = res?.children?.[0]?.block_id;
    if (!blockId) throw Error('未获取图片块 ID，请核对远端文档');
    const image = {blockId,relPath};
    try {
      if (await fillImage(api,mediaCtx.vault,safeDoc,mediaCtx.baseDir,image,checkWrite)) return;
    } catch(e) { checkWrite(); image.error=e.message; }
    failedImages.push(relPath);
    pendingImages.push(image);
  };
  let batch = [];
  const flushBatch = async () => {
    if (!batch.length) return;
    checkWrite();
    await api.post('/docx/v1/documents/' + safeDoc + '/blocks/' + safeDoc + '/children', { children: batch });
    if (onWritten) onWritten(batch.length);
    batch = [];
  };
  for (const b of blocks) {
    if (b._image) {
      await flushBatch();
      await imageAt(safeDoc,b._image.relPath);
      if (onWritten) onWritten(1);
    } else if (b._table) {
      await flushBatch();
      const { rows, cols, hasHeader } = b._table;
      // Feishu Docx API limits table creation to max 9 rows per table block
      for (let start = 0; start < rows.length; start += 9) {
        checkWrite();
        const chunk = rows.slice(start, start + 9);
        const tRes = await api.post('/docx/v1/documents/' + safeDoc + '/blocks/' + safeDoc + '/children', {
          children: [{ block_type: 31, table: { property: { row_size: chunk.length, column_size: cols, header_row: start === 0 && Boolean(hasHeader) } } }]
        });
        const cellIds = tRes?.children?.[0]?.table?.cells || [];
        const cellTasks = [];
        for (let r = 0; r < chunk.length; r++) {
          for (let c = 0; c < cols; c++) {
            const text = chunk[r][c];
            const cellId = cellIds[r * cols + c];
            if (!text) continue;
            if (!cellId) throw Error('表格第 '+(start+r+1)+' 行、第 '+(c+1)+' 列缺少单元格 ID，内容未写入');
            cellTasks.push({ text, cellId });
          }
        }
        await runPool(cellTasks, 3, async ({ text, cellId }) => {
          const cellImg = text.trim().match(/^!\[[^\]]*\]\(\.\/(_assets\/[A-Za-z0-9._-]+)\)$/);
          if (cellImg && mediaCtx?.vault) {
            await imageAt(cellId, cellImg[1]);
            return;
          }
          checkWrite();
          await api.post('/docx/v1/documents/' + safeDoc + '/blocks/' + validId(cellId) + '/children', {
            children: [{ block_type: 2, text: { elements: parseInlineMarkdown(text) } }]
          });
        });
      }
      if (onWritten) onWritten(1);
    } else {
      batch.push(b);
      if (batch.length >= 50) await flushBatch();
    }
  }
  await flushBatch();
  return { failedImages, pendingImages };
}

class QuickConnectModal extends Modal {
  constructor(app, plugin, onDone, opts = {}) { super(app); this.plugin = plugin; this.onDone = onDone; this.opts = opts || {}; this.aborted = false; this.timer = null; this.countdownTimer = null; this.lastForceNewApp = Boolean(this.opts.forceNewApp); this.permissionMode = this.opts.targetAccount?.permissionMode || this.opts.permissionMode || 'readonly'; this.pendingApp = null; }
  onOpen() {
    this.aborted = false;
    if (!this.opts.targetAccount && this.opts.skipSetup !== true) {
      this.renderSetupChoice();
      return;
    }
    void this.runFlow(Boolean(this.opts.forceNewApp));
  }
  renderSetupChoice() {
    this.clearTimers();
    const el = this.contentEl; el.empty();
    const hasSharedApp = Boolean(this.plugin.settings.sharedQuickAppId && this.plugin.getQuickSecret('appSecret'));
    el.createEl('h2', { text: '添加飞书账号', attr: { style: 'margin:0 0 8px;font-size:18px;' } });
    el.createEl('p', { text: '可为不同账号分别设置「仅只读」或「可读写」权限。', attr: { style: 'color:var(--text-muted);font-size:13px;margin:0 0 12px;' } });
    new Setting(el)
      .setName('权限模式')
      .setDesc('仅只读：仅允许拉取到本地，服务端禁止写入；可读写：允许向该账号上传和新建文档。')
      .addDropdown(d => d
        .addOption('readonly', '🔒 仅只读（默认，防误改）')
        .addOption('readwrite', '✏️ 可读写（允许上传到飞书）')
        .setValue(this.permissionMode)
        .onChange(v => { this.permissionMode = v; }));

    let createNew = true;
    if (hasSharedApp) {
      const box = el.createDiv({ attr: { style: 'border:1px solid var(--background-modifier-border);border-radius:10px;background:var(--background-secondary);margin:10px 0 14px;' } });
      const makeOpt = (isNew, title, desc, borderTop) => {
        const row = box.createDiv({ attr: { style: 'padding:10px 12px;cursor:pointer;' + (borderTop ? 'border-top:1px solid var(--background-modifier-border);' : '') } });
        const titleEl = row.createEl('div', { attr: { style: 'font-weight:600;font-size:14px;' } });
        row.createEl('div', { text: desc, attr: { style: 'font-size:12px;color:var(--text-muted);margin-top:2px;' } });
        const sync = () => { titleEl.setText((createNew === isNew ? '● ' : '○ ') + title); };
        row.addEventListener('click', () => { createNew = isNew; opt1Sync(); opt2Sync(); });
        return sync;
      };
      const opt1Sync = makeOpt(true, '创建独立应用（推荐）', '适用于不同组织或需要不同权限模式的账号', false);
      const opt2Sync = makeOpt(false, '复用已有应用', '适用于同一组织且权限模式相同的账号', true);
      opt1Sync(); opt2Sync();
    }
    const footer = el.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;gap:8px;margin-top:12px;' } });
    const cancelBtn = footer.createEl('button', { text: '取消' });
    cancelBtn.addEventListener('click', () => this.close());
    const nextBtn = footer.createEl('button', { text: '继续扫码', cls: 'mod-cta' });
    nextBtn.addEventListener('click', () => { void this.runFlow(createNew || this.permissionMode === 'readwrite'); });
  }
  clearTimers() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.countdownTimer) { clearInterval(this.countdownTimer); this.countdownTimer = null; }
  }
  onClose() {
    this.aborted = true;
    this.clearTimers();
    this.contentEl.empty();
  }
  renderStep({ step, total, title, desc, url, userCode, expiresIn, statusText, isError, canRetry }) {
    this.clearTimers();
    const el = this.contentEl; el.empty();
    el.createEl('h2', { text: '快速连接飞书（' + step + '/' + total + '）', attr: { style: 'margin:0 0 6px;font-size:18px;' } });
    el.createEl('div', { text: title, attr: { style: 'font-weight:600;font-size:14px;margin-bottom:6px;' } });
    if (desc) el.createEl('p', { text: desc, attr: { style: 'color:var(--text-muted);font-size:13px;margin:0 0 12px;' } });
    if (url) {
      const box = el.createDiv({ attr: { style: 'padding:14px;border-radius:10px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);text-align:center;margin-bottom:12px;' } });
      const qrSrc = makeQrDataUrl(url);
      if (qrSrc) {
        const qrWrap = box.createDiv({ attr: { style: 'display:inline-block;padding:8px;background:#ffffff;border-radius:10px;margin-bottom:10px;' } });
        qrWrap.createEl('img', { attr: { src: qrSrc, alt: '飞书授权二维码', style: 'width:184px;height:184px;display:block;' } });
      }
      if (userCode) {
        box.createEl('div', { text: '确认码：' + userCode, attr: { style: 'font-family:var(--font-monospace);font-size:15px;font-weight:700;letter-spacing:1px;margin-bottom:8px;' } });
      }
      if (expiresIn > 0) {
        let left = Math.round(expiresIn);
        const cdEl = box.createEl('div', { text: '二维码有效剩余 ' + left + ' 秒', attr: { style: 'font-size:12px;color:var(--text-muted);margin-bottom:10px;' } });
        this.countdownTimer = setInterval(() => {
          left--;
          if (left <= 0) {
            if (this.countdownTimer) { clearInterval(this.countdownTimer); this.countdownTimer = null; }
            cdEl.setText('二维码已过期，请点击下方「刷新二维码」');
            cdEl.style.color = 'var(--text-error)';
          } else {
            cdEl.setText('二维码有效剩余 ' + left + ' 秒');
          }
        }, 1000);
      }
      const btnRow = box.createDiv({ attr: { style: 'display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-bottom:8px;' } });
      const openBtn = btnRow.createEl('button', { text: '在浏览器打开授权页', cls: 'mod-cta' });
      openBtn.addEventListener('click', () => { window.open(url, '_blank'); });
      const copyBtn = btnRow.createEl('button', { text: '复制链接' });
      copyBtn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(url); new Notice('授权链接已复制'); }
        catch (_) { new Notice('复制失败，请直接扫码或点击打开按钮'); }
      });
      box.createEl('div', { text: '请用飞书手机端扫码，或点击按钮在浏览器确认，本窗口会自动完成。', attr: { style: 'font-size:12px;color:var(--text-muted);' } });
    }
    if (statusText) {
      el.createEl('div', { text: statusText, attr: { style: 'font-size:13px;margin-bottom:12px;' + (isError ? 'color:var(--text-error);' : 'color:var(--text-muted);') } });
    }
    const footer = el.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;gap:8px;' } });
    if (canRetry) {
      const retryBtn = footer.createEl('button', { text: '刷新二维码 / 重试', cls: 'mod-cta' });
      retryBtn.addEventListener('click', () => { this.aborted = false; void this.runFlow(this.lastForceNewApp); });
    }
    const cancelBtn = footer.createEl('button', { text: isError ? '关闭' : '取消' });
    cancelBtn.addEventListener('click', () => this.close());
  }
  async waitPoll(fn, intervalSec, expiresInSec) {
    const deadline = Date.now() + expiresInSec * 1000;
    let interval = intervalSec;
    while (!this.aborted && Date.now() < deadline) {
      await new Promise(resolve => { this.timer = setTimeout(resolve, interval * 1000); });
      if (this.aborted) return null;
      const res = await fn();
      if (res.done) return res;
      if (res.slowDown) interval += 5;
    }
    if (this.aborted) return null;
    throw Error('二维码已过期，请点击「刷新二维码 / 重试」');
  }
  async runFlow(forceNewApp = false) {
    this.lastForceNewApp = Boolean(forceNewApp);
    try {
      const targetAcct = this.opts.targetAccount || null;
      let clientId = '', clientSecret = '';
      if (targetAcct) {
        clientId = targetAcct.appId || '';
        clientSecret = this.plugin.getAccountSecret(targetAcct.id, 'appSecret');
      } else if (this.pendingApp?.clientId && this.pendingApp?.clientSecret) {
        clientId = this.pendingApp.clientId;
        clientSecret = this.pendingApp.clientSecret;
      } else if (!forceNewApp) {
        clientId = this.plugin.settings.sharedQuickAppId || '';
        clientSecret = this.plugin.getQuickSecret('appSecret');
      }

      if (!clientId || !clientSecret) {
        const permLabel = this.permissionMode === 'readwrite' ? '可读写权限（允许上传）' : '最小只读权限';
        this.renderStep({ step: 1, total: 2, title: '正在发起个人应用创建…', desc: '将申请 ' + permLabel + '。', statusText: '连接飞书中…' });
        const reg = await beginAppRegistration(this.permissionMode);
        if (this.aborted) return;
        this.renderStep({
          step: 1, total: 2,
          title: '第一步：扫码创建个人飞书应用（' + (this.permissionMode === 'readwrite' ? '可读写' : '仅只读') + '）',
          desc: '无需进入飞书开放平台手动配置。',
          url: reg.url, userCode: reg.userCode, expiresIn: reg.expiresIn,
          statusText: '等待你在飞书中确认创建…'
        });
        const regRes = await this.waitPoll(() => pollAppRegistration(reg.deviceCode), reg.interval, reg.expiresIn);
        if (!regRes || this.aborted) return;
        clientId = regRes.clientId;
        clientSecret = regRes.clientSecret;
        this.pendingApp = { clientId, clientSecret };
        if (this.permissionMode === 'readonly' && !this.plugin.settings.sharedQuickAppId) {
          this.plugin.setQuickSecret('appSecret', clientSecret);
          this.plugin.settings.sharedQuickAppId = clientId;
          await this.plugin.saveData(this.plugin.settings);
        }
      }

      this.renderStep({ step: 2, total: 2, title: '正在发起用户身份授权…', desc: targetAcct ? '请使用目标账号「' + (targetAcct.userName || targetAcct.openId) + '」扫码完成重新授权。' : '授权后可直接同步你有权访问的知识库，无需添加机器人。', statusText: '连接飞书中…' });
      const dev = await beginDeviceAuth(clientId, clientSecret, this.permissionMode);
      if (this.aborted) return;
      this.renderStep({
        step: 2, total: 2,
        title: targetAcct ? '重新授权：' + (targetAcct.userName || targetAcct.openId) : '第二步：扫码授权读取你的飞书知识库',
        desc: targetAcct ? '请确保使用同一飞书账号扫码确认。' : '使用你的飞书用户身份读取文档，后续自动续期。',
        url: dev.url, userCode: dev.userCode, expiresIn: dev.expiresIn,
        statusText: '等待你在飞书中同意授权…'
      });
      const tokRes = await this.waitPoll(() => pollDeviceToken(clientId, clientSecret, dev.deviceCode), dev.interval, dev.expiresIn);
      if (!tokRes || this.aborted) return;

      const profile = await fetchUserProfile(tokRes.accessToken);
      if (!profile.openId) {
        throw Error('获取当前飞书用户身份（open_id）失败，为防止多账号同步记录混淆已中止，请点击重试');
      }
      if (targetAcct && targetAcct.openId && profile.openId !== targetAcct.openId) {
        throw Error('扫码账号（' + (profile.name || profile.openId) + '）与目标账号（' + (targetAcct.userName || targetAcct.openId) + '）不一致，已取消本次重新授权');
      }
      const now = Date.now();
      const acctId = 'user:' + profile.openId;
      this.plugin.bumpSession();
      this.plugin.setAccountSecret(acctId, 'appSecret', clientSecret);
      this.plugin.setAccountSecret(acctId, 'userToken', tokRes.accessToken);
      this.plugin.setAccountSecret(acctId, 'refreshToken', tokRes.refreshToken || '');
      this.plugin.settings.authMode = 'quick';
      const acctObj = {
        id: acctId,
        openId: profile.openId,
        appId: clientId,
        userName: profile.name || '飞书用户',
        permissionMode: this.permissionMode,
        writeUnlocked: false,
        expiresAt: now + tokRes.expiresIn * 1000,
        refreshExpiresAt: tokRes.refreshExpiresIn ? now + tokRes.refreshExpiresIn * 1000 : 0,
        scope: tokRes.scope
      };
      this.plugin.upsertQuickAccount(acctObj);
      this.plugin.syncAccountBucket();
      await this.plugin.saveData(this.plugin.settings);
      new Notice('飞书账号「' + acctObj.userName + '」连接成功！正在获取知识库列表…', 6000);
      this.close();
      if (this.onDone) await this.onDone();
    } catch (e) {
      if (!this.aborted) {
        this.renderStep({ step: 1, total: 2, title: '连接未完成', desc: '', statusText: e.message || String(e), isError: true, canRetry: true });
      }
    }
  }
}

class PushNoteModal extends Modal {
  constructor(app, plugin, file) { super(app); this.plugin = plugin; this.file = file; }
  onOpen() {
    const el = this.contentEl; el.empty();
    el.createEl('h2', { text: '推送至飞书（新建文档）', attr: { style: 'margin:0 0 10px;font-size:18px;' } });
    el.createEl('div', { text: '来源笔记：📄 ' + this.file.path, attr: { style: 'font-size:13px;padding:8px 10px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);margin-bottom:12px;word-break:break-all;' } });

    const writableAccounts = (this.plugin.settings.accounts || []).filter(a => a.permissionMode === 'readwrite' && a.writeUnlocked && hasWriteScopes(a.scope));
    if (!writableAccounts.length) {
      el.createEl('p', { text: '当前没有已解锁写入且具备写入权限的飞书账号。请先在插件设置中添加「可读写」账号并解锁写入保护锁。', attr: { style: 'color:var(--text-error);font-size:13px;' } });
      const f = el.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;margin-top:12px;' } });
      f.createEl('button', { text: '关闭' }).addEventListener('click', () => this.close());
      return;
    }

    let selectedAcctId = writableAccounts.some(a => a.id === this.plugin.settings.activeAccountId) ? this.plugin.settings.activeAccountId : writableAccounts[0].id;
    let selectedSpaceId = '';
    const getSpacesFor = (acctId) => {
      const bucket = this.plugin.settings.accountStates?.[acctId];
      return Array.isArray(bucket?.spaces) ? bucket.spaces : [];
    };

    const form = el.createDiv();
    const renderForm = () => {
      form.empty();
      const spaces = getSpacesFor(selectedAcctId);
      if (!spaces.some(x => x.space_id === selectedSpaceId)) {
        selectedSpaceId = '';
      }
      new Setting(form)
        .setName('目标账号')
        .setDesc('仅列出已授权读写且已解锁写入保护锁的账号。')
        .addDropdown(d => {
          for (const a of writableAccounts) {
            d.addOption(a.id, (a.userName || a.id) + (a.label ? '（' + a.label + '）' : ''));
          }
          d.setValue(selectedAcctId).onChange(v => { selectedAcctId = v; selectedSpaceId = ''; renderForm(); });
        });

      const spaceSetting = new Setting(form)
        .setName('目标知识库')
        .setDesc(spaces.length ? '将在所选知识库根目录新建一篇文档（不会覆盖已有文档）。' : '该账号尚未拉取知识库列表，请先切换到该账号刷新知识库列表。');
      if (spaces.length) {
        spaceSetting.addDropdown(d => {
          d.addOption('', '请选择目标知识库');
          for (const sp of spaces) d.addOption(sp.space_id, sp.name + ' (' + sp.space_id + ')');
          d.setValue(selectedSpaceId).onChange(v => { selectedSpaceId = v; pushBtn.disabled = !v; });
        });
      }

      const footer = form.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px;' } });
      const cancelBtn = footer.createEl('button', { text: '取消' });
      cancelBtn.addEventListener('click', () => this.close());
      const pushBtn = footer.createEl('button', { text: '确认推送', cls: 'mod-cta' });
      if (!selectedSpaceId) pushBtn.disabled = true;
      pushBtn.addEventListener('click', async () => {
        pushBtn.disabled = true;
        cancelBtn.disabled = true;
        pushBtn.setText('推送中…');
        try {
          const sp = spaces.find(x => x.space_id === selectedSpaceId);
          if (!sp) throw Error('请选择目标知识库');
          await this.plugin.executePushNote(this.file, selectedAcctId, selectedSpaceId, sp?.name || selectedSpaceId);
          this.close();
        } catch (e) {
          new Notice('推送失败：' + e.message, 15000);
          pushBtn.disabled = false;
          cancelBtn.disabled = false;
          pushBtn.setText('确认推送');
        }
      });
    };
    renderForm();
  }
  onClose() { this.contentEl.empty(); }
}

function collectLocalFolderTree(vault, folderPath) {
  const root = vault.getAbstractFileByPath(normalizePath(folderPath));
  if (!root || !Array.isArray(root.children)) throw Error('找不到本地目录：' + folderPath);
  const walkFolder = (folder) => {
    const items = Array.isArray(folder.children) ? [...folder.children] : [];
    const mdMap = new Map();
    const subFolders = [];
    const looseFiles = [];
    for (const child of items) {
      const name = child.name || '';
      if (!name || name.startsWith('.') || name === '_assets') continue;
      if (Array.isArray(child.children)) {
        subFolders.push(child);
      } else if (child.extension === 'md') {
        mdMap.set((child.basename || name.replace(/\.md$/i, '')).toLowerCase(), child);
      }
    }
    const usedMd = new Set();
    const nodes = [];
    subFolders.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
    for (const sf of subFolders) {
      const key = (sf.name || '').toLowerCase();
      const matchedMd = mdMap.get(key) || null;
      if (matchedMd) usedMd.add(key);
      const kids = walkFolder(sf);
      if (matchedMd || kids.length) {
        nodes.push({ title: sf.name, dirPath: sf.path, file: matchedMd, children: kids });
      }
    }
    for (const [k, f] of mdMap.entries()) {
      if (!usedMd.has(k)) looseFiles.push(f);
    }
    looseFiles.sort((a, b) => (a.basename || '').localeCompare(b.basename || '', 'zh-CN'));
    for (const f of looseFiles) {
      nodes.push({ title: f.basename || f.name.replace(/\.md$/i, ''), file: f, children: [] });
    }
    return nodes;
  };
  return walkFolder(root);
}
function countTreeNodes(nodes) {
  let n = 0;
  for (const x of nodes || []) n += 1 + countTreeNodes(x.children);
  return n;
}
function listVaultChildFolders(folder) {
  return (folder?.children || [])
    .filter(c => Array.isArray(c.children) && c.name && !c.name.startsWith('.') && c.name !== '_assets' && c.name !== 'Feishu-Sync-Reports')
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}
function openCascadingFolderMenu(vault, anchorEl, currentPath, onSelect) {
  const rootFolder = vault?.getRoot ? vault.getRoot() : null;
  const topFolders = listVaultChildFolders(rootFolder);
  if (!topFolders.length) {
    new Notice('当前库下没有可选的文件夹');
    return;
  }
  const menu = new Menu();
  const buildItems = (targetMenu, folders, depth) => {
    for (const folder of folders) {
      const subFolders = depth < 5 ? listVaultChildFolders(folder) : [];
      targetMenu.addItem(item => {
        item.setTitle(folder.name).setIcon('folder');
        if (currentPath === folder.path && typeof item.setChecked === 'function') item.setChecked(true);
        if (subFolders.length && typeof item.setSubmenu === 'function') {
          const sub = item.setSubmenu();
          sub.addItem(selfItem => {
            selfItem.setTitle('选择「' + folder.name + '」整个目录').setIcon('folder-check');
            if (currentPath === folder.path && typeof selfItem.setChecked === 'function') selfItem.setChecked(true);
            selfItem.onClick(() => onSelect(folder.path));
          });
          sub.addSeparator();
          buildItems(sub, subFolders, depth + 1);
        } else {
          item.onClick(() => onSelect(folder.path));
        }
      });
    }
  };
  buildItems(menu, topFolders, 0);
  const rect = anchorEl.getBoundingClientRect();
  menu.showAtPosition({ x: Math.round(rect.left), y: Math.round(rect.bottom + 4) });
}

class BatchPushModal extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onOpen() {
    const el = this.contentEl; el.empty();
    el.createEl('h2', { text: '整库批量推送到飞书（迁移）', attr: { style: 'margin:0 0 8px;font-size:18px;' } });
    el.createEl('p', { text: '将 Obsidian 本地目录按原文件夹层级批量推送到已解锁的可读写飞书账号（新建文档，不覆盖已有文档）。', attr: { style: 'color:var(--text-muted);font-size:13px;margin:0 0 12px;' } });

    const writableAccounts = (this.plugin.settings.accounts || []).filter(a => a.permissionMode === 'readwrite' && a.writeUnlocked && hasWriteScopes(a.scope));
    if (!writableAccounts.length) {
      el.createEl('p', { text: '当前没有已解锁写入且具备写入权限的飞书账号。请先在插件设置中解锁目标可读写账号。', attr: { style: 'color:var(--text-error);font-size:13px;' } });
      const f = el.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;margin-top:12px;' } });
      f.createEl('button', { text: '关闭' }).addEventListener('click', () => this.close());
      return;
    }

    const rootFolder = this.app.vault.getRoot ? this.app.vault.getRoot() : null;
    const topFolders = listVaultChildFolders(rootFolder);

    if (!topFolders.length) {
      el.createEl('p', { text: '当前 Obsidian 库下没有可推送的文件夹。', attr: { style: 'color:var(--text-muted);font-size:13px;' } });
      const f = el.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;margin-top:12px;' } });
      f.createEl('button', { text: '关闭' }).addEventListener('click', () => this.close());
      return;
    }

    let selectedDir = '';
    let selectedAcctId = writableAccounts.some(a => a.id === this.plugin.settings.activeAccountId) ? this.plugin.settings.activeAccountId : writableAccounts[0].id;
    const suggestSpaceName = (dir) => {
      const seg = String(dir || '').split('/').pop() || '';
      return seg.replace(/^(?:Feishu|[^-]+)-/, '') || seg;
    };
    let newSpaceName = '';
    const pickDefaultSpace = (acctId, dir) => {
      if (!dir) return '__AUTO_CREATE__';
      const spaces = Array.isArray(this.plugin.settings.accountStates?.[acctId]?.spaces) ? this.plugin.settings.accountStates[acctId].spaces : [];
      const wanted = suggestSpaceName(dir).toLowerCase();
      const matched = spaces.find(sp => String(sp.name || '').trim().toLowerCase() === wanted);
      return matched ? matched.space_id : '__AUTO_CREATE__';
    };
    let selectedSpaceId = '__AUTO_CREATE__';

    const form = el.createDiv();
    const renderForm = () => {
      form.empty();
      const spaces = Array.isArray(this.plugin.settings.accountStates?.[selectedAcctId]?.spaces)
        ? this.plugin.settings.accountStates[selectedAcctId].spaces
        : [];
      if (selectedSpaceId !== '__AUTO_CREATE__' && !spaces.some(x => x.space_id === selectedSpaceId)) {
        selectedSpaceId = '__AUTO_CREATE__';
      }

      const dirSetting = new Setting(form)
        .setName('来源本地目录')
        .setDesc('点击展开多级目录菜单，悬停文件夹可向右展开下一级子目录。');
      const pickerBtn = dirSetting.controlEl.createEl('button', {
        cls: 'dropdown',
        text: selectedDir || '选择本地目录…',
        attr: { type: 'button', style: 'min-width:200px;text-align:left;padding-right:28px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }
      });
      pickerBtn.addEventListener('click', () => {
        openCascadingFolderMenu(this.app.vault, pickerBtn, selectedDir, (picked) => {
          selectedDir = picked;
          newSpaceName = suggestSpaceName(selectedDir);
          selectedSpaceId = pickDefaultSpace(selectedAcctId, selectedDir);
          renderForm();
        });
      });

      new Setting(form)
        .setName('目标账号')
        .setDesc('仅列出已授权读写且已解锁写入保护锁的账号。')
        .addDropdown(d => {
          for (const a of writableAccounts) {
            d.addOption(a.id, (a.userName || a.id) + (a.label ? '（' + a.label + '）' : ''));
          }
          d.setValue(selectedAcctId).onChange(v => { selectedAcctId = v; selectedSpaceId = pickDefaultSpace(v, selectedDir); renderForm(); });
        });

      new Setting(form)
        .setName('目标知识库')
        .setDesc('可选择已有知识库，或直接在目标账号下自动新建一个新知识库。')
        .addDropdown(d => {
          d.addOption('__AUTO_CREATE__', '+ 自动新建知识库');
          for (const sp of spaces) d.addOption(sp.space_id, sp.name + ' (' + sp.space_id + ')');
          d.setValue(selectedSpaceId).onChange(v => { selectedSpaceId = v; renderForm(); });
        });

      if (selectedSpaceId === '__AUTO_CREATE__') {
        new Setting(form)
          .setName('新知识库名称')
          .setDesc('将在目标账号下创建此知识库，并把所有笔记推送进去。')
          .addText(t => t.setPlaceholder('输入新知识库名称').setValue(newSpaceName).onChange(v => { newSpaceName = v.trim(); }));
      }

      if (selectedDir) {
        try {
          const previewTree = collectLocalFolderTree(this.app.vault, selectedDir);
          const totalN = countTreeNodes(previewTree);
          const pushedMap = this.plugin.settings.accountStates?.[selectedAcctId]?.pushedNodes || {};
          let existingN = 0;
          const countExisting = (ns) => {
            for (const x of ns) {
              const k = x.file ? x.file.path : ('dir:' + x.dirPath);
              const rec = pushedMap[selectedSpaceId + '::' + k] || (pushedMap[k]?.spaceId === selectedSpaceId ? pushedMap[k] : null);
              if (selectedSpaceId !== '__AUTO_CREATE__' && rec) existingN++;
              countExisting(x.children);
            }
          };
          countExisting(previewTree);
          form.createEl('div', {
            text: '预计扫描 ' + totalN + ' 个节点' + (existingN ? '（其中 ' + existingN + ' 个已有推送记录，未变化将自动跳过）' : '（将全部新建到目标知识库）'),
            attr: { style: 'font-size:12px;color:var(--text-muted);padding:6px 10px;border-radius:6px;background:var(--background-secondary);margin:8px 0 4px;' }
          });
        } catch (_) {}
      }

      const footer = form.createDiv({ attr: { style: 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px;' } });
      const cancelBtn = footer.createEl('button', { text: '取消' });
      cancelBtn.addEventListener('click', () => this.close());
      const pushBtn = footer.createEl('button', { text: '开始批量推送', cls: 'mod-cta' });
      if (!selectedDir) pushBtn.disabled = true;
      pushBtn.addEventListener('click', async () => {
        if (selectedSpaceId === '__AUTO_CREATE__' && !newSpaceName.trim()) {
          new Notice('请输入新知识库名称');
          return;
        }
        pushBtn.disabled = true;
        cancelBtn.disabled = true;
        pushBtn.setText('推送中…');
        try {
          const sp = spaces.find(x => x.space_id === selectedSpaceId);
          this.close();
          await this.plugin.executeBatchPush({
            localDir: selectedDir,
            targetAccountId: selectedAcctId,
            targetSpaceId: selectedSpaceId === '__AUTO_CREATE__' ? '' : selectedSpaceId,
            targetSpaceName: sp?.name || newSpaceName,
            autoCreateSpace: selectedSpaceId === '__AUTO_CREATE__',
            newSpaceName: newSpaceName.trim()
          });
        } catch (e) {
          new Notice('批量推送失败：' + e.message, 15000);
        }
      });
    };
    renderForm();
  }
  onClose() { this.contentEl.empty(); }
}

class Confirm extends Modal {
  constructor(app, targets, action) { super(app); this.targets=Array.isArray(targets)?targets:[]; this.action=action; }
  onOpen() {
    const el=this.contentEl; el.empty();
    el.createEl('h2',{text:'同步飞书知识库',attr:{style:'margin:0 0 8px;font-size:18px;'}});
    el.createEl('div',{text:'将同步以下 '+this.targets.length+' 个知识库：',attr:{style:'font-size:13px;color:var(--text-muted);margin-bottom:8px;'}});
    const box=el.createDiv({attr:{style:'max-height:220px;overflow-y:auto;border:1px solid var(--background-modifier-border);border-radius:8px;background:var(--background-secondary);margin-bottom:10px;'}});
    this.targets.forEach((t,idx)=>{
      const row=box.createDiv({attr:{style:'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 12px;font-size:13px;'+(idx?'border-top:1px solid var(--background-modifier-border);':'')}});
      row.createEl('span',{text:t.label,attr:{style:'font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'}});
      row.createEl('span',{text:'→  '+t.dest,attr:{style:'color:var(--text-muted);font-family:var(--font-monospace);font-size:12px;flex-shrink:0;'}});
    });
    el.createEl('div',{text:'冲突按设置处理，有转换警告时自动跳过更新以保护本地笔记。',attr:{style:'font-size:12px;color:var(--text-muted);margin-bottom:14px;'}});
    const footer=el.createDiv({attr:{style:'display:flex;justify-content:flex-end;gap:8px;'}});
    footer.createEl('button',{text:'取消'}).addEventListener('click',()=>this.close());
    footer.createEl('button',{text:'开始同步',cls:'mod-cta'}).addEventListener('click',()=>{this.close(); void this.action();});
  }
  onClose(){this.contentEl.empty();}
}

module.exports = class FeishuStudy extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.settings.importedHashes = this.settings.importedHashes || {};
    this.settings.importedNodes = this.settings.importedNodes || {};
    this.settings.remoteTimes = this.settings.remoteTimes || {};
    this.settings.accountStates = this.settings.accountStates || {};
    this.settings.accounts = Array.isArray(this.settings.accounts) ? this.settings.accounts : [];
    this.authSessionId = 0;
    this.refreshingAccountId = '';
    this.pushing = false;
    this.migrateQuickAccounts();
    for (const a of this.settings.accounts) {
      if (a) a.writeUnlocked = false;
    }
    if (!this.settings.authMode) {
      this.settings.authMode = (this.settings.appId || this.settings.secretId) && !this.settings.accounts.length ? 'custom' : 'quick';
    }
    this.syncAccountBucket();
    this.normalizeSpaces();
    this.addSettingTab(new Settings(this.app,this));
    this.ribbonEl=this.addRibbonIcon('cloud-download','Feishu Sync Hub',()=>this.openSettings());
    this.statusBarEl=this.addStatusBarItem ? this.addStatusBarItem() : null;
    this.addCommand({id:'check-study',name:'完整预检飞书知识库（只读）',callback:()=>this.runImport(true)});
    this.addCommand({id:'preview-study',name:'预览知识库一级目录',callback:()=>this.runPreview()});
    this.addCommand({id:'import-study',name:'同步飞书知识库',callback:()=>this.confirmImport()});
    this.addCommand({id:'push-active-note',name:'推送当前笔记到飞书（新建文档）',callback:()=>this.pushActiveNote()});
    this.addCommand({id:'batch-push-folder',name:'批量推送本地目录到飞书（整库迁移）',callback:()=>new BatchPushModal(this.app,this).open()});
    this.setupAutoSync();
    if (this.settings.syncOnStartup) {
      this.startupTimer = setTimeout(() => { if (!this.running) void this.runImport(false, true); }, 5000);
    }
  }
  onunload() {
    if (this.autoSyncTimer) { clearInterval(this.autoSyncTimer); this.autoSyncTimer = null; }
    if (this.startupTimer) { clearTimeout(this.startupTimer); this.startupTimer = null; }
  }
  setupAutoSync() {
    if (this.autoSyncTimer) { clearInterval(this.autoSyncTimer); this.autoSyncTimer = null; }
    if (!this.settings.autoSync) return;
    const raw = Number(this.settings.syncIntervalMin);
    const mins = Number.isFinite(raw) && raw >= 5 && raw <= 1440 ? Math.round(raw) : 30;
    this.autoSyncTimer = setInterval(() => {
      if (!this.running) void this.runImport(false, true);
    }, mins * 60 * 1000);
  }
  setSyncStatus(text) {
    if (this.ribbonEl?.classList) this.ribbonEl.classList.toggle('fws-ribbon-spin', Boolean(text));
    if (this.statusBarEl?.setText) this.statusBarEl.setText(text || '');
  }
  openSettings() {
    if (this.app.setting) {
      this.app.setting.open();
      this.app.setting.openTabById(this.manifest?.id || 'feishu-sync-hub');
    }
  }
  confirmImport() {
    try {
      const targets=this.getTargets();
      new Confirm(this.app,targets,()=>this.runImport()).open();
    } catch(e){new Notice('配置有误：'+e.message,15000);}
  }
  applyDirLayoutToSpaces() {
    const prefix = this.getDefaultDestPrefix();
    for (const sp of this.settings.spaces || []) {
      if (!sp?.space_id) continue;
      const tail = safeName(sp.name || sp.space_id);
      sp.dest = prefix + tail;
    }
  }
  getDefaultDestPrefix() {
    let base = 'Feishu';
    if (this.settings.authMode === 'quick') {
      const acct = this.getActiveAccount();
      const uname = (acct?.label || acct?.userName || '').trim();
      if (uname && uname !== '飞书用户') base = safeName(uname);
    }
    return this.settings.dirLayout === 'grouped' ? (base + '/' + base + '-') : (base + '-');
  }
  normalizeSpaces() {
    const list=Array.isArray(this.settings.spaces)?this.settings.spaces:[];
    const curId=(this.settings.spaceId||'').trim();
    const curDest=(this.settings.destDir||'').trim();
    const curName=(this.settings.spaceName||'').trim();
    if(!list.length && curId && this.settings.authMode!=='quick') {
      this.settings.spaces=[{space_id:curId,name:curName||curId,dest:curDest||'Feishu-'+safeName(curName||curId),enabled:true}];
      return;
    }
    this.settings.spaces=list.filter(x=>x&&x.space_id).map(x=>{
      const name = String(x.name||x.space_id).trim()||String(x.space_id).trim();
      const dest = String(x.dest||(x.space_id===curId&&curDest?curDest:this.getDefaultDestPrefix()+safeName(name))).trim();
      return {
        space_id:String(x.space_id).trim(),
        name,
        dest,
        pushSrc:String(x.pushSrc||'').trim(),
        enabled:typeof x.enabled==='boolean'?x.enabled:x.space_id===curId,
        manual:Boolean(x.manual)
      };
    });
  }
  getTargets(forPush = false) {
    if(!Array.isArray(this.settings.spaces) || !this.settings.spaces.length) this.normalizeSpaces();
    const enabled=this.settings.spaces.filter(x=>x.enabled);
    if(!enabled.length) throw Error('请先在插件设置中启用至少一个知识库');
    const seenDest=[];
    return enabled.map(x=>{
      const spaceId=validId(x.space_id);
      const chosenPath = forPush ? (x.pushSrc || x.dest || '') : (x.dest || '');
      const rawDest=chosenPath.trim().replace(/\\/g,'/').replace(/^\/+|\/+$/g,'');
      if(!rawDest || rawDest.split('/').some(p=>!p||p==='.'||p==='..')) throw Error('知识库「'+x.name+'」的本地'+(forPush?'推送来源':'保存')+'目录无效');
      const dest=normalizePath(rawDest);
      if (!forPush) {
        const key=dest.toLowerCase();
        for(const prev of seenDest) {
          if(prev.key===key) throw Error('多个已启用的知识库不能共用同一保存目录：'+dest);
          if(key.startsWith(prev.key+'/') || prev.key.startsWith(key+'/')) throw Error('多个已启用的知识库保存目录不能互相嵌套：'+prev.dest+' 与 '+dest);
        }
        seenDest.push({key,dest});
      }
      return {spaceId,dest,label:x.name||spaceId};
    });
  }
  bumpSession() {
    this.authSessionId = (this.authSessionId || 0) + 1;
    return this.authSessionId;
  }
  assertSession(epoch) {
    if ((this.authSessionId || 0) !== epoch) {
      throw Error('飞书账号已切换或连接已断开，已中止本次操作');
    }
  }
  async fetchSpaces() {
    const sessionEpoch = this.authSessionId || 0;
    this.normalizeSpaces();
    const api = await this.client();
    const items = await api.pages('/wiki/v2/spaces');
    this.assertSession(sessionEpoch);
    const prev = new Map(this.settings.spaces.map(x=>[x.space_id,x]));
    const fetchedIds = new Set();
    const merged = [];
    for (const x of items) {
      if (!x || !/^[A-Za-z0-9_-]+$/.test(x.space_id || '')) continue;
      fetchedIds.add(x.space_id);
      const name = String(x.name || x.space_id).trim() || x.space_id;
      const old = prev.get(x.space_id);
      merged.push({
        space_id: x.space_id,
        name,
        dest: old?.dest || (this.getDefaultDestPrefix() + safeName(name)),
        pushSrc: old?.pushSrc || '',
        enabled: old ? old.enabled : false,
        manual: false
      });
    }
    for (const old of this.settings.spaces) {
      if (!fetchedIds.has(old.space_id) && old.manual) merged.push(old);
    }
    this.settings.spaces = merged;
    await this.saveSettingsState();
    return merged;
  }
  getQuickSecret(kind) {
    const id = QUICK_SECRET_IDS[kind];
    if (!id || !this.app?.secretStorage?.getSecret) return '';
    return this.app.secretStorage.getSecret(id) || '';
  }
  setQuickSecret(kind, value) {
    const id = QUICK_SECRET_IDS[kind];
    if (!id || !this.app?.secretStorage?.setSecret) throw Error('当前 Obsidian 不支持 SecretStorage 写入，请升级 Obsidian');
    this.app.secretStorage.setSecret(id, String(value || ''));
  }
  getAccountSecret(accountId, kind) {
    if (!accountId || !this.app?.secretStorage?.getSecret) return '';
    const v = this.app.secretStorage.getSecret(accountSecretId(accountId, kind)) || '';
    if (v) return v;
    if (kind === 'appSecret') return this.getQuickSecret('appSecret');
    return '';
  }
  setAccountSecret(accountId, kind, value) {
    if (!accountId || !this.app?.secretStorage?.setSecret) throw Error('当前 Obsidian 不支持 SecretStorage 写入，请升级 Obsidian');
    this.app.secretStorage.setSecret(accountSecretId(accountId, kind), String(value || ''));
  }
  migrateQuickAccounts() {
    if (!Array.isArray(this.settings.accounts)) this.settings.accounts = [];
    const qa = this.settings.quickAuth;
    let changed = false;
    const clearLegacyUserTokens = () => {
      try {
        if (this.app?.secretStorage?.setSecret) {
          this.app.secretStorage.setSecret(QUICK_SECRET_IDS.userToken, '');
          this.app.secretStorage.setSecret(QUICK_SECRET_IDS.refreshToken, '');
        }
      } catch (_) {}
    };
    if (qa && qa.appId && qa.openId && !this.settings.accounts.length) {
      const id = 'user:' + qa.openId;
      try {
        const u = this.getQuickSecret('userToken');
        const r = this.getQuickSecret('refreshToken');
        const s = this.getQuickSecret('appSecret');
        if (!u || !s) throw Error('旧版凭据不完整，请重新扫码连接');
        this.setAccountSecret(id, 'userToken', u);
        if (r) this.setAccountSecret(id, 'refreshToken', r);
        this.setAccountSecret(id, 'appSecret', s);
        if (!this.getAccountSecret(id, 'userToken')) throw Error('新密钥写入校验失败');
        this.settings.accounts.push({
          id,
          openId: qa.openId,
          appId: qa.appId,
          userName: qa.userName || '飞书用户',
          label: '',
          expiresAt: qa.expiresAt || 0,
          refreshExpiresAt: qa.refreshExpiresAt || 0,
          scope: qa.scope || ''
        });
        this.settings.activeAccountId = id;
        if (!this.settings.sharedQuickAppId) this.settings.sharedQuickAppId = qa.appId;
        clearLegacyUserTokens();
        changed = true;
      } catch (e) {
        new Notice('旧版飞书账号迁移未完成：' + (e.message || e) + '，请重新扫码连接', 10000);
      }
    } else if (this.settings.accounts.length) {
      for (const acct of this.settings.accounts) {
        if (!acct?.id) continue;
        if (!this.getAccountSecret(acct.id, 'userToken') && qa?.openId && acct.openId === qa.openId) {
          try {
            const u = this.getQuickSecret('userToken');
            const r = this.getQuickSecret('refreshToken');
            const s = this.getQuickSecret('appSecret');
            if (u) {
              this.setAccountSecret(acct.id, 'userToken', u);
              if (r) this.setAccountSecret(acct.id, 'refreshToken', r);
              if (s && !this.getAccountSecret(acct.id, 'appSecret')) this.setAccountSecret(acct.id, 'appSecret', s);
              if (this.getAccountSecret(acct.id, 'userToken')) {
                clearLegacyUserTokens();
                changed = true;
              }
            }
          } catch (_) {}
        }
      }
    }
    if (this.settings.accounts.length && !this.settings.accounts.some(a => a.id === this.settings.activeAccountId)) {
      this.settings.activeAccountId = this.settings.accounts[0].id;
      changed = true;
    }
    if (changed) void this.saveData(this.settings);
  }
  getActiveAccount() {
    if (!Array.isArray(this.settings.accounts)) return null;
    return this.settings.accounts.find(a => a.id === this.settings.activeAccountId) || this.settings.accounts[0] || null;
  }
  upsertQuickAccount(acct) {
    if (!Array.isArray(this.settings.accounts)) this.settings.accounts = [];
    const idx = this.settings.accounts.findIndex(a => a.id === acct.id);
    if (idx >= 0) {
      this.settings.accounts[idx] = { ...this.settings.accounts[idx], ...acct };
    } else {
      this.settings.accounts.push({ label: '', ...acct });
    }
    this.settings.activeAccountId = acct.id;
    this.settings.quickAuth = this.settings.accounts.find(a => a.id === acct.id) || null;
  }
  async switchQuickAccount(accountId) {
    if (!this.settings.accounts?.some(a => a.id === accountId)) return;
    if (this.settings.activeAccountId === accountId && this.settings.authMode === 'quick') return;
    this.bumpSession();
    this.settings.authMode = 'quick';
    this.settings.activeAccountId = accountId;
    this.settings.quickAuth = this.getActiveAccount();
    this.syncAccountBucket();
    this.normalizeSpaces();
    await this.saveData(this.settings);
  }
  async removeQuickAccount(accountId) {
    const wasActive = this.settings.activeAccountId === accountId;
    if (wasActive) {
      this.bumpSession();
      this.refreshingAccountId = '';
    }
    try {
      if (this.app?.secretStorage?.setSecret) {
        this.app.secretStorage.setSecret(accountSecretId(accountId, 'userToken'), '');
        this.app.secretStorage.setSecret(accountSecretId(accountId, 'refreshToken'), '');
        this.app.secretStorage.setSecret(accountSecretId(accountId, 'appSecret'), '');
      }
    } catch (_) {}
    this.settings.accounts = (this.settings.accounts || []).filter(a => a.id !== accountId);
    if (wasActive) {
      this.settings.activeAccountId = this.settings.accounts[0]?.id || '';
      this.settings.quickAuth = this.getActiveAccount();
      this.syncAccountBucket();
    }
    await this.saveData(this.settings);
  }
  getAccountKey() {
    if (this.settings.authMode === 'quick') {
      const acct = this.getActiveAccount();
      if (acct?.id) return acct.id;
      return 'quick:none';
    }
    const id = (this.settings.appId || '').trim();
    return id ? 'app:' + id : 'custom:none';
  }
  syncAccountBucket() {
    const key = this.getAccountKey();
    if (!this.settings.accountStates || typeof this.settings.accountStates !== 'object') this.settings.accountStates = {};
    if (!this.settings.accountStates[key]) {
      const hasLegacy = Object.keys(this.settings.importedHashes || {}).length > 0 || (this.settings.spaces || []).length > 0;
      const isFirstBucket = Object.keys(this.settings.accountStates).length === 0;
      if (isFirstBucket && hasLegacy) {
        this.settings.accountStates[key] = {
          importedHashes: this.settings.importedHashes || {},
          importedNodes: this.settings.importedNodes || {},
          remoteTimes: this.settings.remoteTimes || {},
          spaces: Array.isArray(this.settings.spaces) ? this.settings.spaces : [],
          lastSyncTime: this.settings.lastSyncTime || 0
        };
      } else {
        this.settings.accountStates[key] = { importedHashes: {}, importedNodes: {}, remoteTimes: {}, spaces: [], lastSyncTime: 0 };
      }
    }
    const b = this.settings.accountStates[key];
    b.importedHashes = b.importedHashes || {};
    b.importedNodes = b.importedNodes || {};
    b.remoteTimes = b.remoteTimes || {};
    b.spaces = Array.isArray(b.spaces) ? b.spaces : [];
    this.settings.importedHashes = b.importedHashes;
    this.settings.importedNodes = b.importedNodes;
    this.settings.remoteTimes = b.remoteTimes;
    this.settings.spaces = b.spaces;
    this.settings.lastSyncTime = b.lastSyncTime || 0;
  }
  async saveSettingsState() {
    const key = this.getAccountKey();
    if (this.settings.accountStates?.[key]) {
      this.settings.accountStates[key].spaces = this.settings.spaces;
      this.settings.accountStates[key].lastSyncTime = this.settings.lastSyncTime || 0;
    }
    await this.saveData(this.settings);
  }
  async disconnectQuickAuth(clearApp = false) {
    const active = this.getActiveAccount();
    if (active) {
      await this.removeQuickAccount(active.id);
    } else {
      this.bumpSession();
    }
    if (clearApp && !this.settings.accounts.length) {
      try {
        if (this.app?.secretStorage?.setSecret) {
          this.app.secretStorage.setSecret(QUICK_SECRET_IDS.appSecret, '');
          this.app.secretStorage.setSecret(QUICK_SECRET_IDS.userToken, '');
          this.app.secretStorage.setSecret(QUICK_SECRET_IDS.refreshToken, '');
        }
      } catch (_) {}
      this.settings.sharedQuickAppId = '';
      this.settings.quickAuth = null;
      await this.saveData(this.settings);
    }
  }
  async client() {
    if (this.settings.authMode === 'quick') {
      const acct = this.getActiveAccount();
      if (!acct) throw Error('请先添加飞书账号');
      return this.clientForAccount(acct);
    }
    if (!this.app.secretStorage || !this.settings.secretId) throw Error('请在插件设置中选择 Obsidian 密钥');
    const secret = this.app.secretStorage.getSecret(this.settings.secretId);
    if (!secret || !this.settings.appId.trim()) throw Error('请填写 App ID 并选择 App Secret');
    return Api.auth(this.settings.appId.trim(),secret);
  }
  assertWriteAllowed(targetAccountId) {
    const acct = targetAccountId
      ? (this.settings.accounts || []).find(a => a.id === targetAccountId)
      : this.getActiveAccount();
    if (!acct) throw Error('尚未连接目标飞书账号');
    if (acct.permissionMode !== 'readwrite') {
      throw Error('账号「' + (acct.userName || acct.id) + '」为只读账号（🔒），飞书服务端已禁止写入');
    }
    if (!hasWriteScopes(acct.scope)) {
      throw Error('账号「' + (acct.userName || acct.id) + '」实际 OAuth 授权缺少写入权限（wiki:wiki / docx:document），请重新授权');
    }
    if (!acct.writeUnlocked) {
      throw Error('账号「' + (acct.userName || acct.id) + '」的写入保护锁已开启，已拦截写入操作');
    }
    return acct;
  }
  async clientForAccount(acct) {
    if (!acct || !acct.appId) throw Error('目标飞书账号凭据无效');
    const clientSecret = this.getAccountSecret(acct.id, 'appSecret');
    let userToken = this.getAccountSecret(acct.id, 'userToken');
    const refreshToken = this.getAccountSecret(acct.id, 'refreshToken');
    if (!clientSecret || !userToken) throw Error('飞书登录凭据缺失，请重新授权');
    const bufferMs = 5 * 60 * 1000;
    if (!acct.expiresAt || Date.now() >= acct.expiresAt - bufferMs) {
      if (!refreshToken) throw Error('飞书登录已过期，请重新扫码连接');
      const sessionEpoch = this.authSessionId || 0;
      const targetAcctId = acct.id;
      this.refreshingAccountId = targetAcctId;
      let next;
      try {
        next = await refreshOAuthToken(acct.appId, clientSecret, refreshToken);
      } finally {
        if (this.refreshingAccountId === targetAcctId) this.refreshingAccountId = '';
      }
      if ((this.authSessionId || 0) !== sessionEpoch || !(this.settings.accounts || []).some(a => a.id === targetAcctId)) {
        throw Error('飞书账号已切换或断开，已丢弃过期续期结果');
      }
      const now = Date.now();
      this.setAccountSecret(targetAcctId, 'userToken', next.accessToken);
      this.setAccountSecret(targetAcctId, 'refreshToken', next.refreshToken || '');
      // An omitted scope retains the previous grant. An explicit empty grant revokes it.
      if (next.scope !== undefined) {
        acct.scope = typeof next.scope === 'string' ? next.scope : '';
        if (!hasWriteScopes(acct.scope)) acct.writeUnlocked = false;
      }
      acct.expiresAt = now + next.expiresIn * 1000;
      if (next.refreshExpiresIn) acct.refreshExpiresAt = now + next.refreshExpiresIn * 1000;
      await this.saveData(this.settings);
      userToken = next.accessToken;
    }
    return new Api(userToken);
  }
  async createWikiSpace(name, expectedId = this.getActiveAccount()?.id) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw Error('请输入新知识库名称');
    if (this.creatingSpace) throw Error('正在创建知识库，请勿重复提交');
    const epoch = this.authSessionId || 0;
    const check = () => {
      this.assertSession(epoch);
      if (this.settings.authMode !== 'quick' || !expectedId || this.getActiveAccount()?.id !== expectedId) {
        throw Error('请在快速连接中重新确认目标账号');
      }
      return this.assertWriteAllowed(expectedId);
    };
    const acct = check();
    this.creatingSpace = true;
    try {
      const api = await this.clientForAccount(acct);
      check();
      let space;
      try {
        const data = await api.post('/wiki/v2/spaces', { name: cleanName, description: '' });
        space = data?.space || data;
        if (!space?.space_id) throw Error('飞书未返回知识库 ID');
      } catch (e) {
        throw Error('未确认创建成功，请先检查飞书或刷新列表，避免重复创建。' + e.message);
      }

      // A confirmed creation must never be reported as failed by a later list request.
      let warning = '';
      try {
        this.assertSession(epoch);
        const list = await this.fetchSpaces();
        if (!list.some(item => item.space_id === space.space_id)) warning = '列表暂未显示新知识库';
      } catch (e) {
        warning = '列表刷新未完成（' + e.message + '）';
      }
      const message = '已为「' + (acct.label || acct.userName || expectedId) + '」创建知识库「' + (space.name || cleanName) + '」';
      return { space, message: warning ? message + '。' + warning + '，请回到该账号点击刷新，无需再次创建。' : message };
    } finally {
      this.creatingSpace = false;
    }
  }
  async executeBatchPush({ localDir, targetAccountId, targetSpaceId, targetSpaceName, autoCreateSpace, newSpaceName, suppressModal = false }) {
    if (this.pushing) throw Error('已有推送任务正在进行中，请稍候');
    this.pushing = true;
    const sessionEpoch = this.authSessionId || 0;
    let createdCount = 0, partialCount = 0, skippedCount = 0, failedCount = 0, doneCount = 0;
    const issues = [], items = [];
    this.setSyncStatus('飞书批量推送：准备中…');
    const checkWrite = () => {
      this.assertSession(sessionEpoch);
      return this.assertWriteAllowed(targetAccountId);
    };
    try {
      const acct = checkWrite();
      const tree = collectLocalFolderTree(this.app.vault, localDir);
      const total = countTreeNodes(tree);
      if (!total) throw Error('目录「' + localDir + '」下没有可推送的 Markdown 笔记');

      const api = await this.clientForAccount(acct);
      checkWrite();

      let spaceId = targetSpaceId;
      let spaceLabel = targetSpaceName || targetSpaceId;
      if (autoCreateSpace) {
        const cleanSpaceName = String(newSpaceName || localDir).trim();
        if (!cleanSpaceName) throw Error('请输入新知识库名称');
        this.setSyncStatus('飞书批量推送：新建知识库 ' + cleanSpaceName + '…');
        const createdSp = await api.post('/wiki/v2/spaces', { name: cleanSpaceName, description: '' });
        const sp = createdSp?.space || createdSp;
        if (!sp?.space_id) throw Error('自动新建知识库失败：飞书未返回 space_id');
        spaceId = sp.space_id;
        spaceLabel = sp.name || cleanSpaceName;
        const bucket = this.settings.accountStates[targetAccountId] || (this.settings.accountStates[targetAccountId] = { importedHashes: {}, importedNodes: {}, remoteTimes: {}, spaces: [], lastSyncTime: 0 });
        if (!bucket.spaces.some(x => x.space_id === spaceId)) {
          bucket.spaces.push({ space_id: spaceId, name: spaceLabel, dest: this.getDefaultDestPrefix() + safeName(spaceLabel), enabled: false, manual: false });
          await this.saveData(this.settings);
        }
      } else {
        const spaces = this.settings.accountStates?.[targetAccountId]?.spaces || [];
        if (!spaceId || !spaces.some(sp => sp.space_id === spaceId)) {
          throw Error('目标知识库无效，请重新选择');
        }
      }

      const bucket = this.settings.accountStates[targetAccountId] || (this.settings.accountStates[targetAccountId] = { importedHashes: {}, importedNodes: {}, remoteTimes: {}, spaces: [], lastSyncTime: 0 });
      bucket.pushedNodes = bucket.pushedNodes || {};
      bucket.importedNodes = bucket.importedNodes || {};
      bucket.importedHashes = bucket.importedHashes || {};
      const remoteNodesByToken = new Map();
      const remoteByParentTitle = new Map();
      if (!autoCreateSpace) {
        this.setSyncStatus('飞书批量推送：核对远端已有节点…');
        const scanRemote = async (parent) => {
          const list = await api.pages('/wiki/v2/spaces/' + validId(spaceId) + '/nodes', parent ? { parent_node_token: parent } : {});
          const subParents = [];
          for (const rn of list) {
            if (rn?.node_token && !remoteNodesByToken.has(rn.node_token)) {
              remoteNodesByToken.set(rn.node_token, rn);
              if (rn.obj_type === 'docx' && rn.title) {
                const ptKey = (parent || '') + '\0' + String(rn.title).trim().toLowerCase();
                if (!remoteByParentTitle.has(ptKey)) remoteByParentTitle.set(ptKey, rn);
              }
              if (rn.has_child) subParents.push(rn.node_token);
            }
          }
          if (subParents.length) await runPool(subParents, 4, sub => scanRemote(sub));
        };
        try {
          await scanRemote('');
        } catch (e) {
          throw Error('核对目标知识库已有节点失败，为防重复上传已中止：' + e.message);
        }
      }

      const self = this;
      const parentLocks = new Map();
      const createWikiNodeSerial = async (parentKey, payload) => {
        const prevLock = parentLocks.get(parentKey) || Promise.resolve();
        let release;
        const nextLock = new Promise(r => { release = r; });
        parentLocks.set(parentKey, prevLock.then(() => nextLock, () => nextLock));
        await prevLock;
        try {
          checkWrite();
          return await api.post('/wiki/v2/spaces/' + validId(spaceId) + '/nodes', payload);
        } finally {
          release();
        }
      };
      let bodyActive = 0;
      const bodyWaiters = [];
      const runBodyTask = async (fn) => {
        if (bodyActive >= 3) await new Promise(r => bodyWaiters.push(r));
        bodyActive++;
        try { return await fn(); }
        finally {
          bodyActive--;
          const next = bodyWaiters.shift();
          if (next) next();
        }
      };
      let saveChain = Promise.resolve();
      const serializedSave = () => {
        saveChain = saveChain.then(() => self.saveData(self.settings));
        return saveChain;
      };

      const normLocalRoot = normalizePath(localDir);
      const toRelativeKey = (node) => {
        if (node.file?.path) {
          const p = normalizePath(node.file.path);
          return p.startsWith(normLocalRoot + '/') ? p.slice(normLocalRoot.length + 1) : p;
        }
        const dp = normalizePath(node.dirPath || node.title);
        const relDir = dp.startsWith(normLocalRoot + '/') ? dp.slice(normLocalRoot.length + 1) : dp;
        return 'dir:' + relDir;
      };

      const pushNodes = async (nodes, parentNodeToken) => {
        const parentKey = parentNodeToken || '__root__';
        await runPool(nodes, 3, async (node) => {
          checkWrite();
          doneCount++;
          this.setSyncStatus('飞书推送 ' + doneCount + '/' + total + ' · ' + node.title.slice(0, 16));
          const relKey = toRelativeKey(node);
          const legacyKey = node.file ? node.file.path : ('dir:' + (node.dirPath || node.title));
          const mapKey = spaceId + '::' + relKey;
          const legacyMapKey = spaceId + '::' + legacyKey;
          const prev = bucket.pushedNodes[mapKey]
            || bucket.pushedNodes[legacyMapKey]
            || (bucket.pushedNodes[legacyKey]?.spaceId === spaceId ? bucket.pushedNodes[legacyKey] : null);
          let nodeToken = '', objToken = '';
          try {
            let md = '', mdHash = '';
            if (node.file) {
              md = await this.app.vault.read(node.file);
              mdHash = digest(md);
            }
            checkWrite();
            const label = node.file?.path || node.title;
            const baseDir = node.file?.path.includes('/') ? node.file.path.slice(0,node.file.path.lastIndexOf('/')) : '';
            let record = prev;
            if (!record && node.file?.path) {
              // 1) Check if this local file was downloaded from this exact Feishu space node
              const importedTok = bucket.importedNodes[normalizePath(node.file.path)];
              const importedRemote = importedTok ? remoteNodesByToken.get(importedTok) : null;
              if (importedRemote?.node_token && importedRemote?.obj_token) {
                record = {
                  spaceId,
                  nodeToken: importedRemote.node_token,
                  objToken: importedRemote.obj_token,
                  hash: bucket.importedHashes[normalizePath(node.file.path)] || mdHash,
                  status: 'completed',
                  pushedAt: Date.now()
                };
                bucket.pushedNodes[mapKey] = record;
                bucket.pushedNodes[legacyMapKey] = record;
                await serializedSave();
              }
            }
            if (!record) {
              // 2) Match existing remote wiki node at the same parent + title so we never create duplicate siblings
              const ptKey = (parentNodeToken || '') + '\0' + String(node.title || '未命名').trim().toLowerCase();
              const matchedRemote = remoteByParentTitle.get(ptKey);
              if (matchedRemote?.node_token && matchedRemote?.obj_token) {
                record = {
                  spaceId,
                  nodeToken: matchedRemote.node_token,
                  objToken: matchedRemote.obj_token,
                  hash: this.settings.pushConflictPolicy === 'overwrite' ? '' : mdHash,
                  status: 'completed',
                  pushedAt: Date.now()
                };
                bucket.pushedNodes[mapKey] = record;
                bucket.pushedNodes[legacyMapKey] = record;
                await serializedSave();
              }
            } else {
              if (!bucket.pushedNodes[mapKey]) bucket.pushedNodes[mapKey] = record;
              if (!bucket.pushedNodes[legacyMapKey]) bucket.pushedNodes[legacyMapKey] = record;
            }
            if (record && !remoteNodesByToken.has(record.nodeToken)) {
              // The node was deleted on Feishu; drop the stale local tracking record and recreate cleanly
              delete bucket.pushedNodes[mapKey];
              delete bucket.pushedNodes[legacyMapKey];
              record = null;
            }
            const clearAndRewriteRemote = async (isUpdate) => {
              await runBodyTask(async () => {
                const safeObj = validId(objToken);
                const {block} = await api.get('/docx/v1/documents/'+safeObj+'/blocks/'+safeObj);
                if (!block || block.block_id !== objToken) {
                  partialCount++;
                  issues.push(label+'：无法读取远端文档结构，请核对正文');
                  return;
                }
                let remainingKids = Array.isArray(block.children) ? block.children.length : 0;
                if (remainingKids > 0 && typeof api.del === 'function') {
                  if (isUpdate) {
                    record.status = 'pending';
                    record.hash = mdHash;
                    await persist();
                  }
                  while (remainingKids > 0) {
                    checkWrite();
                    const chunk = Math.min(50, remainingKids);
                    await api.del('/docx/v1/documents/'+safeObj+'/blocks/'+safeObj+'/children/batch_delete', {
                      start_index: 0,
                      end_index: chunk
                    });
                    remainingKids -= chunk;
                  }
                } else if (remainingKids > 0) {
                  partialCount++;
                  issues.push(label+'：上次中断，无法确认远端为空，已停止追加，请核对正文');
                  return;
                } else if (isUpdate) {
                  record.hash = mdHash;
                }
                await writeBody(isUpdate);
              });
            };
            if (record && remoteNodesByToken.has(record.nodeToken)) {
              nodeToken = record.nodeToken;
              objToken = record.objToken;
              if (node.file && record.hash !== mdHash) {
                if (this.settings.pushConflictPolicy === 'overwrite') {
                  await clearAndRewriteRemote(true);
                } else {
                  skippedCount++;
                  issues.push(label+'：本地内容有变更，已保留远端版本（可在设置中切换为覆盖更新飞书文档）');
                }
              } else if (record.status === 'pending') {
                await clearAndRewriteRemote(false);
              } else if (record.hasFailedImages && record.pendingImages?.length) {
                await runBodyTask(async () => {
                  const remaining = [];
                  for (const image of record.pendingImages) {
                    checkWrite();
                    try {
                      if (await fillImage(api,this.app.vault,objToken,baseDir,image,checkWrite,true)) continue;
                    } catch(e) { checkWrite(); }
                    remaining.push(image);
                  }
                  await finish(remaining);
                });
              } else if (record.hasFailedImages) {
                partialCount++;
                issues.push(label+'：旧记录缺少图片位置，需手动核对，已保留原文');
              } else {
                skippedCount++;
                items.push('已跳过（无变化） · '+label);
              }
            } else {
              const payload = {obj_type:'docx',node_type:'origin',title:node.title || '未命名'};
              if (parentNodeToken) payload.parent_node_token = parentNodeToken;
              const res = await createWikiNodeSerial(parentKey, payload);
              nodeToken = res?.node?.node_token;
              objToken = res?.node?.obj_token;
              if (!nodeToken || !objToken) throw Error('建节点结果不确定，请核对远端后再试');
              record = {spaceId,nodeToken,objToken,hash:mdHash,status:'pending',pushedAt:Date.now()};
              bucket.pushedNodes[mapKey] = record;
              bucket.pushedNodes[legacyMapKey] = record;
              await persist();
              await runBodyTask(() => writeBody());
            }

            async function persist() {
              try { await serializedSave(); }
              catch(e) { throw Object.assign(Error('迁移进度保存失败，请核对远端：'+e.message),{stopBatch:true}); }
              checkWrite();
            }
            async function writeBody(isUpdate = false) {
              const result = node.file
                ? await writeFeishuBlocks(api,objToken,markdownToFeishuBlocks(md),checkWrite,null,{vault:self.app.vault,baseDir})
                : {pendingImages:[]};
              await finish(result.pendingImages, isUpdate);
            }
            async function finish(pendingImages, isUpdate = false) {
              const failedImages=pendingImages.map(x=>x.relPath);
              Object.assign(record,{hash:mdHash,status:failedImages.length?'partial':'completed',pendingImages,
                failedImages,hasFailedImages:Boolean(failedImages.length),pushedAt:Date.now()});
              if (node.file?.path && !failedImages.length) {
                const normPath = normalizePath(node.file.path);
                bucket.importedHashes[normPath] = mdHash;
                bucket.importedNodes[normPath] = nodeToken;
              }
              await persist();
              if (failedImages.length) {
                partialCount++;
                issues.push(label+'：未上传 '+failedImages.length+' 张图片（'+failedImages.join('、')+'）');
                items.push('部分成功（缺图） · '+label);
              } else {
                createdCount++;
                items.push((isUpdate ? '已更新 · ' : '已完成 · ') + label);
              }
            }
          } catch (e) {
            checkWrite();
            if (e.stopBatch) throw e;
            failedCount++;
            const children = countTreeNodes(node.children);
            skippedCount += children;
            doneCount += children;
            issues.push((node.file?.path || node.title)+'：'+e.message+(children?'；未处理 '+children+' 个子节点':''));
            return;
          }
          if (node.children?.length && nodeToken) {
            await pushNodes(node.children, nodeToken);
          }
        });
      };

      await pushNodes(tree, '');
      await this.saveData(this.settings);
      this.setSyncStatus('');
      let reportPath = '';
      if (!suppressModal) {
        if (issues.length) {
          reportPath = await this.writeReportFile('推送报告', '飞书推送报告', issues);
        }
        new ResultModal(this.app, {
          title: '批量推送完成',
          subtitle: '来源目录：' + localDir + ' → ' + (acct.userName || acct.id) + ' · ' + spaceLabel,
          stats: [
            { label: '已推送', value: createdCount, tone: createdCount ? 'ok' : '' },
            { label: '部分成功', value: partialCount, tone: partialCount ? 'accent' : '' },
            { label: '跳过', value: skippedCount },
            { label: '失败', value: failedCount, tone: failedCount ? 'error' : '' }
          ],
          issues,
          items,
          report: reportPath
        }).open();
      }
      return { spaceId, spaceLabel, localDir, createdCount, partialCount, skippedCount, failedCount, issues, items, reportPath };
    } catch (e) {
      this.setSyncStatus('');
      const allIssues = [localDir + '：' + e.message, ...issues];
      if (suppressModal) {
        throw Object.assign(e, { partialResult: { createdCount, partialCount, skippedCount, failedCount, issues: allIssues, items } });
      }
      let reportPath = '';
      try {
        reportPath = await this.writeReportFile('推送报告', '飞书推送报告（中断）', allIssues);
      } catch (_) {}
      new ResultModal(this.app, {
        title: '批量推送中断',
        subtitle: '已推送 ' + createdCount + ' 个节点',
        issues: allIssues,
        items,
        report: reportPath
      }).open();
      throw e;
    } finally {
      this.setSyncStatus('');
      this.pushing = false;
    }
  }
  async pushSelectedSpaces() {
    try {
      const acct = this.assertWriteAllowed();
      const targets = this.getTargets(true);
      if (targets.length === 1) {
        const t = targets[0];
        await this.executeBatchPush({
          localDir: t.dest,
          targetAccountId: acct.id,
          targetSpaceId: t.spaceId,
          targetSpaceName: t.label,
          autoCreateSpace: false
        });
        return;
      }
      let createdCount = 0, partialCount = 0, skippedCount = 0, failedCount = 0;
      const allIssues = [], allItems = [], dirs = [];
      let abortedErr = null;
      for (const t of targets) {
        dirs.push(t.dest + ' → ' + t.label);
        try {
          const res = await this.executeBatchPush({
            localDir: t.dest,
            targetAccountId: acct.id,
            targetSpaceId: t.spaceId,
            targetSpaceName: t.label,
            autoCreateSpace: false,
            suppressModal: true
          });
          createdCount += res.createdCount;
          partialCount += res.partialCount;
          skippedCount += res.skippedCount;
          failedCount += res.failedCount;
          allIssues.push(...res.issues);
          allItems.push(...res.items);
        } catch (e) {
          if (e.partialResult) {
            createdCount += e.partialResult.createdCount;
            partialCount += e.partialResult.partialCount;
            skippedCount += e.partialResult.skippedCount;
            failedCount += e.partialResult.failedCount + 1;
            allIssues.push(...e.partialResult.issues);
            allItems.push(...e.partialResult.items);
          } else {
            failedCount++;
            allIssues.push(t.dest + '：' + e.message);
          }
          abortedErr = e;
          break;
        }
      }
      let reportPath = '';
      if (allIssues.length) {
        reportPath = await this.writeReportFile('推送报告', abortedErr ? '飞书推送报告（中断）' : '飞书推送报告', allIssues);
      }
      new ResultModal(this.app, {
        title: abortedErr ? '批量推送中断' : '批量推送完成',
        dirs,
        stats: [
          { label: '已推送', value: createdCount, tone: createdCount ? 'ok' : '' },
          { label: '部分成功', value: partialCount, tone: partialCount ? 'accent' : '' },
          { label: '跳过', value: skippedCount },
          { label: '失败', value: failedCount, tone: failedCount ? 'error' : '' }
        ],
        issues: allIssues,
        items: allItems,
        report: reportPath
      }).open();
    } catch (e) {
      new Notice('推送失败：' + e.message, 12000);
    }
  }
  pushActiveNote() {
    const file = this.app.workspace?.getActiveFile?.();
    if (!file || file.extension !== 'md') {
      new Notice('请先在编辑器中打开一篇 Markdown 笔记', 6000);
      return;
    }
    new PushNoteModal(this.app, this, file).open();
  }
  async executePushNote(file, targetAccountId, targetSpaceId, targetSpaceName) {
    if (this.pushing) throw Error('已有推送任务正在进行中，请稍候');
    this.pushing = true;
    const sessionEpoch = this.authSessionId || 0;
    let createdDocId = '', writtenBlocks = 0, totalBlocks = 0, attempted = false;
    const checkTarget = () => {
      this.assertSession(sessionEpoch);
      const account = this.assertWriteAllowed(targetAccountId);
      const spaces = this.settings.accountStates?.[targetAccountId]?.spaces || [];
      if (!targetSpaceId || !spaces.some(sp => sp.space_id === targetSpaceId)) {
        throw Error('请重新选择目标账号下的知识库');
      }
      return account;
    };
    try {
      const acct = checkTarget();
      const md = await this.app.vault.read(file);
      const blocks = markdownToFeishuBlocks(md);
      totalBlocks = blocks.length;
      const api = await this.clientForAccount(acct);
      checkTarget();
      validId(targetSpaceId);
      attempted = true;
      const created = await api.post('/wiki/v2/spaces/' + targetSpaceId + '/nodes', {
        obj_type: 'docx',
        node_type: 'origin',
        title: file.basename || '未命名'
      });
      createdDocId = created?.node?.obj_token || '';
      if (!createdDocId) throw Error('创建飞书文档节点失败：未返回文档 ID');
      const baseDir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
      const {failedImages} = await writeFeishuBlocks(api, createdDocId, blocks, checkTarget, (n) => { writtenBlocks += n; }, { vault: this.app.vault, baseDir });
      if (failedImages.length) {
        new Notice('「'+file.basename+'」已创建，未上传 '+failedImages.length+' 张图片：'+failedImages.join('、'),15000);
        return {docId:createdDocId,writtenBlocks,failedImages};
      }
      new Notice('已将「' + file.basename + '」推送到「' + (acct.userName || '飞书') + ' · ' + (targetSpaceName || targetSpaceId) + '」（新建文档）', 8000);
      return { docId: createdDocId, writtenBlocks };
    } catch (e) {
      if (createdDocId) {
        throw Error('推送中断，已在飞书创建文档（已确认写入 ' + writtenBlocks + '/' + totalBlocks + ' 块），请先检查目标文档，避免重复推送。原因：' + e.message);
      }
      if (attempted) throw Error('未确认文档是否创建成功，请先检查目标知识库，避免重复推送。' + e.message);
      throw e;
    } finally {
      this.pushing = false;
    }
  }
  async runPreview() {
    try {
      const targets=this.getTargets(); const api=await this.client(); const parts=[];
      for(const t of targets){
        const list=await api.pages('/wiki/v2/spaces/'+t.spaceId+'/nodes');
        parts.push(t.label+'('+list.length+'): '+list.map(x=>x.title).join('、'));
      }
      new Notice(parts.join('\n'),15000);
    } catch(e){new Notice('预览失败：'+e.message,15000);}
  }
  async ensureDir(path) {
    let current=''; for (const part of path.split('/')) { current=current?current+'/'+part:part; const found=this.app.vault.getAbstractFileByPath(current); if (!found) await this.app.vault.createFolder(current); else if (!('children' in found)) throw Error('路径被文件占用：'+current); }
  }
  async writeReportFile(prefix, heading, issues) {
    const reportDir = 'Feishu-Sync-Reports';
    await this.ensureDir(reportDir);
    const ts = formatReportTime();
    let reportPath = normalizePath(reportDir + '/' + prefix + '-' + ts + '.md');
    let seq = 2;
    while (this.app.vault.getAbstractFileByPath(reportPath)) {
      reportPath = normalizePath(reportDir + '/' + prefix + '-' + ts + '-' + seq + '.md');
      seq++;
    }
    await this.app.vault.create(reportPath, formatReportMarkdown(heading, issues));
    return reportPath;
  }
  getAssetLimit() {
    const mb = Number(this.settings.maxAssetMB);
    const safeMb = Number.isFinite(mb) && mb >= 1 && mb <= 500 ? Math.round(mb) : 25;
    return { mb: safeMb, bytes: safeMb * 1024 * 1024 };
  }
  getSlideTimeoutSec() {
    const sec = Number(this.settings.slideExportTimeoutSec);
    return Number.isFinite(sec) && sec >= 30 && sec <= 600 ? Math.round(sec) : 90;
  }
  async resolveConflict(c, mode) {
    const check = () => { if (c.sessionEpoch != null) this.assertSession(c.sessionEpoch); };
    check();
    if (mode === 'local') return '已保留本地版本';
    if (c.flushAssets) await c.flushAssets();
    check();
    if (mode === 'remote') {
      if (c.kind === 'docx') await this.app.vault.process(c.existing, () => c.content);
      else await this.app.vault.modifyBinary(c.existing, c.bytes);
      check();
      this.settings.importedHashes[c.file] = c.hash;
      this.settings.importedNodes[c.file] = c.nodeId;
      if (c.remoteTime > 0) this.settings.remoteTimes[c.file] = c.remoteTime;
      await this.saveData(this.settings);
      return '已使用云端版本覆盖';
    }
    const dot = c.file.lastIndexOf('.');
    const copyPath = normalizePath((dot > 0 ? c.file.slice(0, dot) : c.file) + ' (飞书云端-' + formatReportTime() + ')' + (dot > 0 ? c.file.slice(dot) : ''));
    if (c.kind === 'docx') await this.app.vault.create(copyPath, c.content);
    else await this.app.vault.createBinary(copyPath, c.bytes);
    check();
    return '已保留两者，云端副本：' + copyPath;
  }
  async runImport(dry=false, silent=false) {
    if (this.running) {if(!silent) new Notice('导入已在运行'); return;}
    const sessionEpoch = this.authSessionId || 0;
    this.running=true; let plan=[], created=0, updated=0, skipped=0, issues=[], conflicts=[];
    const modeLabel=dry?'飞书预检':'飞书同步';
    this.setSyncStatus(modeLabel+'：连接中…');
    try {
      const targets=this.getTargets();
      const assetLimit=this.getAssetLimit();
      const api=await this.client(); this.assertSession(sessionEpoch); const self=this; const traversed=new Set();
      const entries=[], docMap=new Map(), failedSpaces=new Set();
      async function collect(spaceId, parent, dir) {
        self.assertSession(sessionEpoch);
        const nodes=await api.pages('/wiki/v2/spaces/'+spaceId+'/nodes',parent ? {parent_node_token:parent} : {});
        const names=new Set(), childDirs=[];
        for (const n of nodes) {
          const id=validId(n.node_token); if (traversed.has(id)) {issues.push('重复节点 '+id); continue;} traversed.add(id);
          const base=safeName(n.title);
          const nameKey=base.toLowerCase();
          const itemLabel=normalizePath(dir+'/'+base);
          if(names.has(nameKey)) {issues.push(itemLabel+'：同级名称冲突，已跳过'); continue;}
          names.add(nameKey);
          entries.push({n,id,base,dir,spaceId});
          if (n.obj_type === 'docx') {
            const linkTarget=normalizePath(dir+'/'+base);
            docMap.set(id,linkTarget);
            if(n.obj_token) docMap.set(n.obj_token,linkTarget);
          }
          if (n.has_child) childDirs.push({id, title:n.title, subDir:normalizePath(dir+'/'+base)});
        }
        if (childDirs.length) {
          await runPool(childDirs, 4, async ({id, title, subDir}) => {
            try { await collect(spaceId, id, subDir); }
            catch(e){ failedSpaces.add(spaceId); issues.push(title+' 子目录失败 '+e.message); }
          });
        }
      }
      await runPool(targets, 3, async (t) => {
        this.setSyncStatus(modeLabel+'：扫描 '+t.label+'…');
        try { await collect(t.spaceId,null,t.dest); }
        catch(e) { failedSpaces.add(t.spaceId); issues.push('知识库「'+t.label+'」读取失败：'+e.message); }
      });
      const isStaleTracked=(trackedId, spaceId)=>Boolean(trackedId && !failedSpaces.has(spaceId) && !traversed.has(trackedId));
      let doneCount=0;
      const totalCount=entries.length;
      const hasMissingAssets=(text, dir)=>{
        const refs=text.match(/\.\/_assets\/[A-Za-z0-9._-]+/g)||[];
        for(const ref of refs){
          const assetPath=normalizePath(dir+'/'+ref.slice(2));
          if(!self.app.vault.getAbstractFileByPath(assetPath)) return true;
        }
        return false;
      };
      await runPool(entries, 3, async ({n,id,base,dir,spaceId}) => {
        self.assertSession(sessionEpoch);
        doneCount++;
        const shortName=(n.title||id).slice(0,18);
        const itemLabel=normalizePath(dir+'/'+base);
        this.setSyncStatus(modeLabel+' '+doneCount+'/'+totalCount+' · '+shortName);
        if (n.obj_type === 'docx') {
          const file=normalizePath(dir+'/'+base+'.md');
          try {
            const existing=self.app.vault.getAbstractFileByPath(file);
            let trackedNode=self.settings.importedNodes?.[file];
            if (existing && trackedNode && trackedNode !== id) {
              if (isStaleTracked(trackedNode, spaceId)) {
                if (!dry) { self.settings.importedNodes[file]=id; trackedNode=id; }
              } else {
                skipped++; throw Error('已有文件对应其他飞书节点，为防误覆盖已跳过');
              }
            }
            const remoteTime=Number(n.obj_edit_time)*1000;
            const oldRemote=Number(self.settings.remoteTimes[file]);
            if (!dry && existing && self.settings.fastSkip !== false && Number.isFinite(remoteTime) && remoteTime>0 && Number.isFinite(oldRemote) && oldRemote>0 && remoteTime===oldRemote) {
              const localText=await self.app.vault.read(existing);
              if (digest(localText)===self.settings.importedHashes[file] && !hasMissingAssets(localText, dir) && !/\[(附件|图片)未下载\]/.test(localText)) {
                skipped++;
                return;
              }
            }
            const doc=validId(n.obj_token), blocks=await api.pages('/docx/v1/documents/'+doc+'/blocks'), images=Object.create(null), mediaErrors=Object.create(null);
            let imageFailed=false;
            const extra=[], pendingAssets=[];
            for(const b of blocks) if(b.sheet){
              try { b.sheetText=await readSheet(api,b.sheet,extra); }
              catch(e){ b.sheetError=e.message; }
            }
            for (const b of [...blocks,...extra]) {
              const isBoard = Boolean(b.board?.token);
              const media = isBoard ? b.board : (b.image||b.file);
              const mapKey = isBoard ? ('board:'+media.token) : media?.token;
              if(!media?.token || images[mapKey]) continue;
              try {
                if(Number(media.size)>assetLimit.bytes) throw Error('超过 '+assetLimit.mb+' MiB');
                const token=validId(media.token);
                const im=isBoard ? await api.boardImage(token,assetLimit.bytes) : await api.media(token,b.file,assetLimit.bytes);
                const assets=normalizePath(dir+'/_assets'), hash=digest(new Uint8Array(im.bytes));
                const name=hash+'.'+im.ext, target=normalizePath(assets+'/'+name);
                const old=self.app.vault.getAbstractFileByPath(target);
                if(old) {
                  if(digest(new Uint8Array(await self.app.vault.readBinary(old)))!==hash) throw Error('本地素材冲突');
                } else if(!dry) {
                  pendingAssets.push({assets,target,bytes:im.bytes});
                }
                images[mapKey]='./_assets/'+name;
              } catch(e) {imageFailed=true; mediaErrors[mapKey]=e.message;}
            }
            const flushAssets=async()=>{
              self.assertSession(sessionEpoch);
              for(const a of pendingAssets){
                if(self.app.vault.getAbstractFileByPath(a.target)) continue;
                await self.ensureDir(a.assets);
                await self.app.vault.createBinary(a.target,a.bytes);
              }
            };
            self.assertSession(sessionEpoch);
            const rendered=render(blocks,doc,images,docMap,mediaErrors);
            issues.push(...rendered.warnings.map(w=>itemLabel+'：'+w));

            const content=rendered.text;
            const shouldReplace=local=>{
              if(self.settings.conflictPolicy==='remote') return true;
              if(!self.settings.importedHashes[file]) return false;
              if(digest(local)===self.settings.importedHashes[file]) return true;
              if(self.settings.conflictPolicy!=='newest') return false;
              const mtime=Number(existing?.stat?.mtime);
              return Number.isFinite(remoteTime) && remoteTime>0 && Number.isFinite(oldRemote) && oldRemote>0 && remoteTime>oldRemote && Number.isFinite(mtime) && mtime>0 && remoteTime>mtime;
            };
            if (dry) {
              let status='将新建';
              if(existing) {
                const local=await self.app.vault.read(existing);
                if(imageFailed||rendered.warnings.length) status='转换警告，跳过';
                else if(local===content) status=self.settings.importedHashes[file]?'无变化':'内容一致，将自动纳入索引';
                else if(!shouldReplace(local)) status='本地修改或未跟踪，跳过';
                else status='将更新';
              } else if(rendered.warnings.length) status='将新建，含占位或警告';
              plan.push(status+' · '+file+' · '+blocks.length+' 块，'+Object.keys(images).length+' 个素材');
            } else if (existing) {
              if (imageFailed || rendered.warnings.length) { skipped++; issues.push(itemLabel+'：转换有警告，为保护现有笔记而跳过更新'); }
              else {
                const prior=await self.app.vault.read(existing);
                if(prior===content) {
                  let restoredAssets=false;
                  if(pendingAssets.length) { await flushAssets(); restoredAssets=true; }
                  let metaChanged=false;
                  const h=digest(content);
                  if(self.settings.importedHashes[file]!==h) {self.settings.importedHashes[file]=h; metaChanged=true;}
                  if(remoteTime>0 && remoteTime!==oldRemote) {self.settings.remoteTimes[file]=remoteTime; metaChanged=true;}
                  if(self.settings.importedNodes[file]!==id) {self.settings.importedNodes[file]=id; metaChanged=true;}
                  if(metaChanged) await self.saveData(self.settings);
                  if(restoredAssets) updated++; else skipped++;
                } else if (!shouldReplace(prior)) {
                  skipped++;
                  issues.push(itemLabel+(self.settings.importedHashes[file]?' 本地已修改，跳过':' 已有本地文件且内容不同，未覆盖'));
                  conflicts.push({kind:'docx',file,existing,localTime:Number(existing?.stat?.mtime)||0,remoteTime:Number.isFinite(remoteTime)?remoteTime:0,content,hash:digest(content),nodeId:id,flushAssets,sessionEpoch});
                } else {
                  await flushAssets();
                  self.assertSession(sessionEpoch);
                  let conflict=false, changed=false;
                  await self.app.vault.process(existing, current=>{ if(current!==prior) {conflict=true;return current;} changed=current!==content; return content; });
                  self.assertSession(sessionEpoch);
                  if(conflict) {skipped++;issues.push(itemLabel+'：本地内容已修改，未覆盖');}
                  else {self.settings.importedHashes[file]=digest(content);self.settings.importedNodes[file]=id;if(remoteTime>0) self.settings.remoteTimes[file]=remoteTime;await self.saveData(self.settings); if(changed) updated++; else skipped++;}
                }
              }
            } else {
              await flushAssets();
              await self.ensureDir(dir);
              self.assertSession(sessionEpoch);
              await self.app.vault.create(file,content); created++;
              self.assertSession(sessionEpoch);
              self.settings.importedHashes[file]=digest(content); self.settings.importedNodes[file]=id; if(remoteTime>0) self.settings.remoteTimes[file]=remoteTime; await self.saveData(self.settings);
            }
          } catch(e) {issues.push(itemLabel+'：'+e.message);}
        } else if (n.obj_type === 'file') {
          try {
            const guessedExt=/\.(pdf|txt|csv|xlsx|docx|pptx|zip|mp3|mp4|wav|m4a|png|jpe?g|gif|webp)$/i.exec(n.title||'')?.[1].toLowerCase();
            const guessedPath=guessedExt?normalizePath(dir+'/'+(new RegExp('\\.'+guessedExt+'$','i').test(base)?base:base+'.'+guessedExt)):null;
            const remoteTime=Number(n.obj_edit_time)*1000;
            if (!dry && guessedPath) {
              const existingQuick=self.app.vault.getAbstractFileByPath(guessedPath);
              const oldRemoteQuick=Number(self.settings.remoteTimes[guessedPath]);
              const trackedQuick=self.settings.importedNodes?.[guessedPath];
              if (existingQuick && self.settings.importedHashes[guessedPath] && (!trackedQuick || trackedQuick===id) && self.settings.fastSkip !== false && Number.isFinite(remoteTime) && remoteTime>0 && Number.isFinite(oldRemoteQuick) && oldRemoteQuick>0 && remoteTime===oldRemoteQuick) {
                skipped++;
                return;
              }
            }
            const downloaded=await api.file(n.obj_token,n.title,assetLimit.bytes);
            self.assertSession(sessionEpoch);
            const hasExt=new RegExp('\\.'+downloaded.ext+'$','i').test(base);
            const targetFile=normalizePath(dir+'/'+(hasExt?base:base+'.'+downloaded.ext));
            const hash=digest(new Uint8Array(downloaded.bytes));
            const existing=self.app.vault.getAbstractFileByPath(targetFile);
            if (existing && !self.settings.importedHashes[targetFile]) { skipped++; throw Error('已有文件未受插件跟踪，未覆盖'); }
            let trackedBin=self.settings.importedNodes?.[targetFile];
            if (existing && trackedBin && trackedBin !== id) {
              if (isStaleTracked(trackedBin, spaceId)) {
                if (!dry) { self.settings.importedNodes[targetFile]=id; trackedBin=id; }
              } else {
                skipped++; throw Error('已有文件对应其他飞书节点，为防误覆盖已跳过');
              }
            }
            const oldRemote=Number(self.settings.remoteTimes[targetFile]);
            const shouldReplaceBin=localHash=>{
              if(self.settings.conflictPolicy==='remote') return true;
              if(localHash===self.settings.importedHashes[targetFile]) return true;
              if(self.settings.conflictPolicy!=='newest') return false;
              const mtime=Number(existing?.stat?.mtime);
              return Number.isFinite(remoteTime) && remoteTime>0 && Number.isFinite(oldRemote) && oldRemote>0 && remoteTime>oldRemote && Number.isFinite(mtime) && mtime>0 && remoteTime>mtime;
            };
            if (dry) {
              let status='将新建（文件）';
              if(existing) {
                const localHash=digest(new Uint8Array(await self.app.vault.readBinary(existing)));
                if(!shouldReplaceBin(localHash)) status='本地修改或时间不明确，跳过（文件）';
                else status=localHash===hash?'无变化（文件）':'将更新（文件）';
              }
              plan.push(status+' · '+targetFile);
            } else if (existing) {
              const localHash=digest(new Uint8Array(await self.app.vault.readBinary(existing)));
              if (!shouldReplaceBin(localHash)) {
                skipped++;
                issues.push(itemLabel+' 本地文件已修改，跳过');
                conflicts.push({kind:'file',file:targetFile,existing,localTime:Number(existing?.stat?.mtime)||0,remoteTime:Number.isFinite(remoteTime)?remoteTime:0,bytes:downloaded.bytes,hash,nodeId:id,sessionEpoch});
              } else if (localHash===hash) {
                let metaChanged=false;
                if(remoteTime>0 && remoteTime!==oldRemote) {self.settings.remoteTimes[targetFile]=remoteTime; metaChanged=true;}
                if(self.settings.importedNodes[targetFile]!==id) {self.settings.importedNodes[targetFile]=id; metaChanged=true;}
                if(metaChanged) await self.saveData(self.settings);
                skipped++;
              } else {
                self.assertSession(sessionEpoch);
                await self.app.vault.modifyBinary(existing,downloaded.bytes);
                self.assertSession(sessionEpoch);
                self.settings.importedHashes[targetFile]=hash; self.settings.importedNodes[targetFile]=id; if(remoteTime>0) self.settings.remoteTimes[targetFile]=remoteTime; await self.saveData(self.settings);
                updated++;
              }
            } else {
              await self.ensureDir(dir);
              self.assertSession(sessionEpoch);
              await self.app.vault.createBinary(targetFile,downloaded.bytes); created++;
              self.assertSession(sessionEpoch);
              self.settings.importedHashes[targetFile]=hash; self.settings.importedNodes[targetFile]=id; if(remoteTime>0) self.settings.remoteTimes[targetFile]=remoteTime; await self.saveData(self.settings);
            }
          } catch(e) {issues.push(itemLabel+' 文件：'+e.message);}
        } else if (n.obj_type === 'sheet') {
          const file=normalizePath(dir+'/'+base+'.md');
          try {
            const existing=self.app.vault.getAbstractFileByPath(file);
            let trackedNode=self.settings.importedNodes?.[file];
            if (existing && trackedNode && trackedNode !== id) {
              if (isStaleTracked(trackedNode, spaceId)) {
                if (!dry) { self.settings.importedNodes[file]=id; trackedNode=id; }
              } else {
                skipped++; throw Error('已有文件对应其他飞书节点，为防误覆盖已跳过');
              }
            }
            const remoteTime=Number(n.obj_edit_time)*1000;
            const oldRemote=Number(self.settings.remoteTimes[file]);
            if (!dry && existing && self.settings.fastSkip !== false && Number.isFinite(remoteTime) && remoteTime>0 && Number.isFinite(oldRemote) && oldRemote>0 && remoteTime===oldRemote) {
              const localText=await self.app.vault.read(existing);
              if (digest(localText)===self.settings.importedHashes[file]) { skipped++; return; }
            }
            const book=validId(n.obj_token);
            const {sheets}=await api.get('/sheets/v3/spreadsheets/'+book+'/sheets/query');
            if (!sheets?.length) throw Error('电子表格没有工作表');
            const parts=[], warnings=[];
            for (const sh of sheets) {
              try {
                const fn=await readSheet(api,{token:book+'_'+sh.sheet_id,sheet_id:sh.sheet_id},[]);
                if (sheets.length>1) parts.push('## '+(sh.title||sh.sheet_id)+'\n\n');
                parts.push(fn({},warnings));
              } catch(e) { warnings.push((sh.title||sh.sheet_id)+'：'+e.message); }
            }
            if (warnings.length) issues.push(...warnings.map(w=>itemLabel+'：'+w));
            const content=parts.join('');
            if (dry) {
              plan.push((existing?'将检查（表格）':'将新建（表格）')+' · '+file+' · '+sheets.length+' 个工作表');
            } else if (existing) {
              const prior=await self.app.vault.read(existing);
              if (prior===content) {
                const h=digest(content);
                if (self.settings.importedHashes[file]!==h || self.settings.importedNodes[file]!==id || (remoteTime>0 && remoteTime!==oldRemote)) {
                  self.settings.importedHashes[file]=h; self.settings.importedNodes[file]=id; if(remoteTime>0) self.settings.remoteTimes[file]=remoteTime; await self.saveData(self.settings);
                }
                skipped++;
              } else if (self.settings.conflictPolicy==='remote' || digest(prior)===self.settings.importedHashes[file]) {
                self.assertSession(sessionEpoch);
                await self.app.vault.process(existing, ()=>content);
                self.settings.importedHashes[file]=digest(content); self.settings.importedNodes[file]=id; if(remoteTime>0) self.settings.remoteTimes[file]=remoteTime; await self.saveData(self.settings);
                updated++;
              } else {
                skipped++;
                issues.push(itemLabel+' 本地已修改，跳过');
                conflicts.push({kind:'docx',file,existing,localTime:Number(existing?.stat?.mtime)||0,remoteTime:Number.isFinite(remoteTime)?remoteTime:0,content,hash:digest(content),nodeId:id,sessionEpoch});
              }
            } else {
              await self.ensureDir(dir);
              self.assertSession(sessionEpoch);
              await self.app.vault.create(file,content); created++;
              self.settings.importedHashes[file]=digest(content); self.settings.importedNodes[file]=id; if(remoteTime>0) self.settings.remoteTimes[file]=remoteTime; await self.saveData(self.settings);
            }
          } catch(e) { issues.push(itemLabel+' 表格：'+e.message); }
        } else if (n.obj_type === 'slides') {
          try {
            const targetFile=normalizePath(dir+'/'+base+'.pdf');
            const remoteTime=Number(n.obj_edit_time)*1000;
            const existing=self.app.vault.getAbstractFileByPath(targetFile);
            const oldRemote=Number(self.settings.remoteTimes[targetFile]);
            let trackedBin=self.settings.importedNodes?.[targetFile];
            if (existing && trackedBin && trackedBin !== id) {
              if (isStaleTracked(trackedBin, spaceId)) {
                if (!dry) { self.settings.importedNodes[targetFile]=id; trackedBin=id; }
              } else {
                skipped++; throw Error('已有文件对应其他飞书节点，为防误覆盖已跳过');
              }
            }
            if (!dry && existing && self.settings.importedHashes[targetFile] && self.settings.fastSkip !== false && Number.isFinite(remoteTime) && remoteTime>0 && Number.isFinite(oldRemote) && oldRemote>0 && remoteTime===oldRemote) {
              skipped++; return;
            }
            if (dry) {
              plan.push((existing?'将检查（幻灯片 PDF）':'将导出（幻灯片 PDF）')+' · '+targetFile);
            } else {
              const exported=await api.exportSlide(n.obj_token,'pdf',assetLimit.bytes,self.getSlideTimeoutSec());
              self.assertSession(sessionEpoch);
              const hash=digest(new Uint8Array(exported.bytes));
              if (existing) {
                const localHash=digest(new Uint8Array(await self.app.vault.readBinary(existing)));
                if (localHash===hash) {
                  if (self.settings.importedHashes[targetFile]!==hash || self.settings.importedNodes[targetFile]!==id || (remoteTime>0 && remoteTime!==oldRemote)) {
                    self.settings.importedHashes[targetFile]=hash; self.settings.importedNodes[targetFile]=id; if(remoteTime>0) self.settings.remoteTimes[targetFile]=remoteTime; await self.saveData(self.settings);
                  }
                  skipped++;
                } else if (self.settings.conflictPolicy==='remote' || localHash===self.settings.importedHashes[targetFile]) {
                  await self.app.vault.modifyBinary(existing,exported.bytes);
                  self.settings.importedHashes[targetFile]=hash; self.settings.importedNodes[targetFile]=id; if(remoteTime>0) self.settings.remoteTimes[targetFile]=remoteTime; await self.saveData(self.settings);
                  updated++;
                } else {
                  skipped++;
                  issues.push(itemLabel+' 本地文件已修改，跳过');
                  conflicts.push({kind:'file',file:targetFile,existing,localTime:Number(existing?.stat?.mtime)||0,remoteTime:Number.isFinite(remoteTime)?remoteTime:0,bytes:exported.bytes,hash,nodeId:id,sessionEpoch});
                }
              } else {
                await self.ensureDir(dir);
                self.assertSession(sessionEpoch);
                await self.app.vault.createBinary(targetFile,exported.bytes); created++;
                self.settings.importedHashes[targetFile]=hash; self.settings.importedNodes[targetFile]=id; if(remoteTime>0) self.settings.remoteTimes[targetFile]=remoteTime; await self.saveData(self.settings);
              }
            }
          } catch(e) { issues.push(itemLabel+' 幻灯片：'+e.message); }
        } else {
          issues.push(itemLabel+'：暂不支持类型 '+n.obj_type);
        }
      });
      this.setSyncStatus('');
      if(dry) {
        let dryReport='';
        if (issues.length) {
          dryReport=await this.writeReportFile('预检报告','飞书预检报告',issues);
        }
        const title=(targets.length===1?targets[0].label:targets.length+' 个知识库')+' 预检结果';
        new ResultModal(this.app,{
          title,
          subtitle:'仅在内存读取，未写入任何笔记文件。',
          dirs:targets.map(t=>t.dest),
          stats:[{label:'节点',value:traversed.size},{label:'文件',value:plan.length,tone:'accent'},{label:'提示 / 警告',value:issues.length,tone:issues.length?'error':''}],
          issues,
          items:plan,
          report:dryReport
        }).open();
        return;
      }
      self.assertSession(sessionEpoch);
      this.settings.lastSyncTime = Date.now();
      await this.saveSettingsState();
      let reportPath='';
      if (issues.length) {
        reportPath=await this.writeReportFile('导入报告','飞书导入报告',issues);
      }
      if (silent) {
        if (created || updated || issues.length) {
          new Notice('飞书自动同步完成：新建 '+created+'，更新 '+updated+'，跳过 '+skipped+(issues.length?'，需检查 '+issues.length+' 项':''), 8000);
        }
      } else {
        new ResultModal(this.app,{
          title:'同步完成',
          dirs:targets.map(t=>t.dest),
          stats:[
            {label:'新建',value:created,tone:created?'ok':''},
            {label:'更新',value:updated,tone:updated?'accent':''},
            {label:'跳过',value:skipped},
            {label:'需检查',value:issues.length,tone:issues.length?'error':''}
          ],
          conflicts,
          issues,
          report:reportPath,
          onResolve:(c,mode)=>this.resolveConflict(c,mode)
        }).open();
      }
    } catch(e) {
      this.setSyncStatus('');
      if (silent) new Notice('飞书自动同步失败：'+e.message, 10000);
      else new ResultModal(this.app,{title:'同步中断',issues:[e.message]}).open();
    } finally {this.setSyncStatus(''); this.running=false;}
  }
};

class Settings extends PluginSettingTab {
  constructor(app,plugin){super(app,plugin);this.plugin=plugin;}
  renderSpaces(el, s) {
    const plugin = this.plugin;
    const active = s.authMode === 'quick' ? plugin.getActiveAccount() : null;
    const canWrite = active?.permissionMode === 'readwrite' && active.writeUnlocked && hasWriteScopes(active.scope);
    const panel = el.createDiv({cls:'fws-spaces'});
    const top = panel.createDiv({cls:'fws-bar'});
    top.createEl('strong',{text:'知识库'});
    const count = top.createEl('span',{cls:'fws-muted'});
    const button = (parent, label, fn, icon) => {
      const btn = parent.createEl('button',{text:label,attr:{type:'button'}});
      if (icon) {
        btn.addClass('clickable-icon');
        btn.setAttribute('aria-label',label);
        btn.title=label;
        setIcon(btn,icon);
      }
      btn.addEventListener('click',()=>fn(btn));
      return btn;
    };
    button(top,'刷新知识库',async btn=>{
      btn.disabled=true;
      try {
        const refreshed = await plugin.fetchSpaces();
        new Notice(refreshed.length ? ('已刷新，共 ' + refreshed.length + ' 个知识库') : '已刷新，当前账号下暂无知识库');
        this.display();
      }
      catch(e){new Notice('刷新失败：'+e.message);}
      finally {btn.disabled=false;}
    },'refresh-cw');
    const isReadWriteAcct = active?.permissionMode === 'readwrite';
    const isPushMode = canWrite && s.spaceActionMode === 'push';
    if(isReadWriteAcct) {
      const modeSwitch = top.createDiv({attr:{style:'display:inline-flex;gap:4px;align-items:center;'}});
      const dlBtn = button(modeSwitch, '下载', async () => { s.spaceActionMode = 'download'; await plugin.saveData(s); this.display(); });
      const ulBtn = button(modeSwitch, '推送', async () => {
        if (!canWrite) { new Notice('请先在上方账号栏点击「🔒 已锁写入」解锁后再切换推送'); return; }
        s.spaceActionMode = 'push'; await plugin.saveData(s); this.display();
      });
      if (!canWrite) ulBtn.title = '请先解锁上方账号的写入保护锁';
      if (!isPushMode) dlBtn.addClass('mod-cta'); else ulBtn.addClass('mod-cta');
    }

    const list=panel.createDiv({cls:'fws-list'});
    if(!s.spaces.length) list.createDiv({cls:'fws-muted',text:canWrite?'暂无知识库，可刷新或点击下方「+ 新建知识库」。':'暂无知识库，可刷新或点击下方「+ 手动添加」。'});
    let inlineRow=null, inlineMode='';
    const closeInline=()=>{ if(inlineRow){ inlineRow.remove(); inlineRow=null; inlineMode=''; } };
    const openInline=(mode)=>{
      if(inlineRow && inlineMode===mode){ closeInline(); return; }
      closeInline();
      inlineMode=mode;
      inlineRow=list.createDiv({cls:'fws-bar'});
      if(mode==='create' && canWrite){
        let pickedDir='';
        const pickerBtn=inlineRow.createEl('button',{
          cls:'dropdown',
          text:'选择本地目录…',
          attr:{type:'button',style:'flex:1;min-width:0;text-align:left;padding-right:28px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'}
        });
        inlineRow.createEl('span',{text:'→',cls:'fws-muted',attr:{style:'margin:0;flex-shrink:0;'}});
        const nameInput=inlineRow.createEl('input',{type:'text',attr:{placeholder:'飞书知识库名',style:'width:32%;min-width:0;'}});
        const submitBtn=button(inlineRow,'创建',async b=>{
          const dir=pickedDir.trim(), name=nameInput.value.trim();
          if(!name) return;
          b.disabled=true; nameInput.readOnly=true; pickerBtn.disabled=true;
          try {
            const result=await plugin.createWikiSpace(name,active.id);
            const spId=result?.space?.space_id;
            if(spId){
              const defaultDest=plugin.getDefaultDestPrefix()+safeName(result.space.name||name);
              const cur=s.spaces.find(x=>x.space_id===spId);
              if(cur){ if(!cur.dest) cur.dest=defaultDest; if(dir) cur.pushSrc=dir; cur.enabled=true; await plugin.saveSettingsState(); }
              else { s.spaces.push({space_id:spId,name:result.space.name||name,dest:defaultDest,pushSrc:dir||defaultDest,enabled:true,manual:false}); await plugin.saveSettingsState(); }
            }
            new Notice(result.message,10000);
            this.display();
          } catch(e){ new Notice(e.message,10000); nameInput.readOnly=false; pickerBtn.disabled=false; b.disabled=false; }
        });
        submitBtn.addClass('mod-cta');
        submitBtn.disabled=true;
        const syncCreateBtn=()=>{ submitBtn.disabled=!nameInput.value.trim() || nameInput.readOnly; };
        pickerBtn.addEventListener('click',()=>{
          openCascadingFolderMenu(this.app.vault,pickerBtn,pickedDir,(dir)=>{
            pickedDir=dir;
            pickerBtn.setText(dir);
            pickerBtn.title=dir;
            const seg=String(dir||'').split('/').pop()||'';
            const suggested=seg.replace(/^(?:Feishu|[^-]+)-/,'')||seg;
            if(suggested) nameInput.value=suggested;
            syncCreateBtn();
          });
        });
        nameInput.addEventListener('input',syncCreateBtn);
        button(inlineRow,'取消',closeInline);
        pickerBtn.focus();
      } else {
        const inlineInput=inlineRow.createEl('input',{type:'text',attr:{placeholder:'输入知识库 ID 或设置页链接',style:'flex:1;min-width:0;'}});
        const submitBtn=button(inlineRow,'添加',async b=>{
          const val=inlineInput.value.trim();
          if(!val) return;
          b.disabled=true; inlineInput.readOnly=true;
          try {
            const id=extractSpaceId(val);
            if(!id) throw Error('请输入有效的知识库 ID 或设置页链接');
            if(s.spaces.some(x=>x.space_id===id)) throw Error('该知识库已在列表中');
            s.spaces.push({space_id:id,name:id,dest:plugin.getDefaultDestPrefix()+safeName(id),enabled:true,manual:true});
            await plugin.saveSettingsState();
            this.display();
          } catch(e){ new Notice(e.message,10000); inlineInput.readOnly=false; b.disabled=false; }
        });
        submitBtn.addClass('mod-cta');
        submitBtn.disabled=true;
        inlineInput.addEventListener('input',()=>{ submitBtn.disabled=!inlineInput.value.trim() || inlineInput.readOnly; });
        button(inlineRow,'取消',closeInline);
        inlineInput.focus();
      }
    };

    const footer=panel.createDiv({cls:'fws-bar'});
    footer.createEl('span',{cls:'fws-muted',text:'上次同步 · '+formatDisplayTime(s.lastSyncTime)});
    if(isPushMode && canWrite) {
      button(footer,'+ 新建知识库',()=>openInline('create'));
    } else {
      button(footer,'+ 手动添加',()=>openInline('manual'));
    }
    const preview=isPushMode?null:button(footer,'只读预检',()=>plugin.runImport(true));
    const sync=button(footer,isPushMode?'立即推送':'立即下载',()=>isPushMode?plugin.pushSelectedSpaces():plugin.confirmImport());
    sync.addClass('mod-cta');
    const update=()=>{
      const n=s.spaces.filter(x=>x.enabled).length;
      count.setText((isPushMode?'推送 · 已选 ':'下载 · 已选 ')+n+' / '+s.spaces.length);
      sync.disabled=!n;
      if(preview) preview.disabled=!n;
    };
    for(const item of s.spaces){
      const row=list.createDiv({cls:'fws-bar'});
      const id=item.space_id;
      const makeTitle=()=>{
        const title=row.createEl('span',{text:item.name,cls:'fws-title',attr:{title:item.name+' · ID '+id}});
        title.addEventListener('click',()=>new Notice(item.name+' · ID '+id));
      };
      const makePath=()=>{
        if (isPushMode) {
          const wrap=row.createDiv({attr:{style:'display:flex;align-items:center;gap:4px;width:48%;min-width:0;'}});
          const path=wrap.createEl('input',{type:'text',attr:{placeholder:'推送来源目录','aria-label':item.name+' 推送来源目录',style:'flex:1;width:auto;min-width:0;'}});
          path.value=item.pushSrc||item.dest||'';
          path.addEventListener('input',async()=>{
            const current=s.spaces.find(x=>x.space_id===id);
            if(current){current.pushSrc=path.value.trim();await plugin.saveSettingsState();}
          });
          button(wrap,'选择推送来源目录',()=>{
            openCascadingFolderMenu(this.app.vault,wrap,path.value.trim(),async(picked)=>{
              path.value=picked;
              const current=s.spaces.find(x=>x.space_id===id);
              if(current){current.pushSrc=picked;await plugin.saveSettingsState();}
            });
          },'folder');
        } else {
          const path=row.createEl('input',{type:'text',attr:{placeholder:'下载保存目录','aria-label':item.name+' 下载保存目录'}});
          path.value=item.dest||'';
          path.addEventListener('input',async()=>{
            const current=s.spaces.find(x=>x.space_id===id);
            if(current){current.dest=path.value.trim();await plugin.saveSettingsState();}
          });
        }
      };
      if (isPushMode) {
        makePath();
        row.createEl('span',{text:'→',cls:'fws-muted',attr:{style:'margin:0;flex-shrink:0;'}});
        makeTitle();
      } else {
        makeTitle();
        row.createEl('span',{text:'→',cls:'fws-muted',attr:{style:'margin:0;flex-shrink:0;'}});
        makePath();
      }
      if(item.manual) button(row,'移除此手动项',async()=>{
        s.spaces=s.spaces.filter(x=>x.space_id!==id);
        await plugin.saveSettingsState();
        this.display();
      },'x');
      const toggle=row.createDiv({cls:'checkbox-container',attr:{role:'switch',tabindex:'0','aria-label':'同步 '+item.name}});
      const paint=()=>{
        toggle.classList.toggle('is-enabled',Boolean(item.enabled));
        toggle.setAttribute('aria-checked',String(Boolean(item.enabled)));
      };
      paint();
      toggle.addEventListener('click',async()=>{
        const current=s.spaces.find(x=>x.space_id===id);
        if(!current) return;
        current.enabled=!current.enabled;
        item.enabled=current.enabled;
        paint();update();await plugin.saveSettingsState();
      });
      toggle.addEventListener('keydown',e=>{if(e.key===' '||e.key==='Enter'){e.preventDefault();toggle.click();}});
    }
    update();
  }
  display(){
    const el=this.containerEl; el.empty(); el.addClass('fws-settings');
    this.plugin.normalizeSpaces();
    const s=this.plugin.settings;

    new Setting(el).setHeading().setName('飞书账号');
    if (!this.app.secretStorage) {el.createEl('p',{text:'当前 Obsidian 不支持 SecretStorage，请更新后再使用。'});return;}
    s.authMode = 'quick';
    {
      const accounts = Array.isArray(s.accounts) ? s.accounts : [];
      if (!accounts.length) {
        const card = el.createDiv({ attr: { style: 'padding:16px;border-radius:10px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);margin-bottom:14px;text-align:center;' } });
        card.createEl('div', { text: '⚪ 未连接 · 连接你的飞书账号', attr: { style: 'font-weight:600;font-size:15px;margin-bottom:6px;' } });
        card.createEl('div', { text: '支持同时登录多个飞书账号，无需手动配置应用凭据', attr: { style: 'font-size:12px;color:var(--text-muted);margin-bottom:12px;' } });
        const btn = card.createEl('button', { text: '扫码连接', cls: 'mod-cta', attr: { style: 'padding:6px 20px;font-size:13px;' } });
        btn.addEventListener('click', () => {
          new QuickConnectModal(this.app, this.plugin, async () => {
            try { await this.plugin.fetchSpaces(); } catch (e) { new Notice('自动获取知识库失败：' + e.message, 10000); }
            this.display();
          }).open();
        });
      } else {
        const head = el.createDiv({ attr: { style: 'display:flex;align-items:center;justify-content:space-between;margin:0 0 8px;' } });
        head.createEl('span', { text: '已连接账号（' + accounts.length + '）· 点击切换当前同步账号', attr: { style: 'font-size:12px;color:var(--text-muted);' } });
        const addBtn = head.createEl('button', { text: '+ 添加飞书账号', cls: 'mod-cta', attr: { style: 'font-size:12px;padding:3px 10px;' } });
        addBtn.addEventListener('click', () => {
          new QuickConnectModal(this.app, this.plugin, async () => {
            try { await this.plugin.fetchSpaces(); } catch (e) { new Notice('自动获取知识库失败：' + e.message, 10000); }
            this.display();
          }).open();
        });
        const acctBox = el.createDiv({ attr: { style: 'max-height:200px;overflow-y:auto;border:1px solid var(--background-modifier-border);border-radius:10px;background:var(--background-secondary);margin-bottom:14px;' } });
        accounts.forEach((acct, idx) => {
          const isActive = acct.id === s.activeAccountId;
          const st = getAccountAuthStatus(acct, this.plugin);
          const row = acctBox.createDiv({ attr: { style: 'display:flex;align-items:center;gap:10px;padding:10px 12px;' + (idx ? 'border-top:1px solid var(--background-modifier-border);' : '') + (isActive ? 'background:var(--background-primary-alt,var(--background-modifier-hover));' : '') } });
          const pick = row.createDiv({ attr: { style: 'flex:1;min-width:0;cursor:pointer;' } });
          const permBadge = acct.permissionMode === 'readwrite' ? '✏️ 可读写' : '🔒 只读';
          pick.setAttr('title', (acct.userName || '飞书用户') + (acct.label ? '（' + acct.label + '）' : '') + ' · ' + permBadge + '\n' + st.desc);
          pick.createEl('div', { text: (isActive ? '● ' : '○ ') + st.dot + ' ' + (acct.userName || '飞书用户') + (acct.label ? '（' + acct.label + '）' : ''), attr: { style: 'font-weight:' + (isActive ? '600' : '500') + ';font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' } });
          pick.createEl('div', { text: permBadge + ' · ' + st.desc, attr: { style: 'font-size:12px;color:var(--text-muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' } });
          pick.addEventListener('click', async () => {
            await this.plugin.switchQuickAccount(acct.id);
            this.display();
          });
          if (acct.permissionMode === 'readwrite') {
            const hasRw = hasWriteScopes(acct.scope);
            const lockBtn = row.createEl('button', {
              text: !hasRw ? '⚠️ 缺写权限' : (acct.writeUnlocked ? '🔓 允许写入' : '🔒 已锁写入'),
              cls: hasRw && acct.writeUnlocked ? 'mod-warning' : '',
              attr: { title: hasRw ? '切换此账号的写入保护锁' : '实际 OAuth 授权不含写入权限，请重新授权', style: 'font-size:12px;padding:3px 8px;flex-shrink:0;' }
            });
            if (!hasRw) lockBtn.disabled = true;
            lockBtn.addEventListener('click', async () => {
              acct.writeUnlocked = !acct.writeUnlocked;
              if (!acct.writeUnlocked) this.plugin.bumpSession();
              await this.plugin.saveData(s);
              this.display();
            });
          }
          const labelInput = row.createEl('input', { type: 'text', attr: { placeholder: '备注', style: 'width:64px;font-size:12px;flex-shrink:0;' } });
          labelInput.value = acct.label || '';
          labelInput.addEventListener('input', async () => {
            acct.label = labelInput.value.trim();
            await this.plugin.saveData(s);
          });
          const reauth = row.createEl('button', { text: st.state === 'expired' ? '重新连接' : '重新授权', cls: st.state === 'expired' ? 'mod-cta' : '', attr: { style: 'font-size:12px;padding:3px 8px;flex-shrink:0;' } });
          reauth.addEventListener('click', () => {
            new QuickConnectModal(this.app, this.plugin, async () => {
              try { await this.plugin.fetchSpaces(); } catch (_) {}
              this.display();
            }, { targetAccount: acct }).open();
          });
          const rem = row.createEl('button', { text: '移除', attr: { style: 'font-size:12px;padding:3px 8px;flex-shrink:0;' } });
          rem.addEventListener('click', async () => {
            await this.plugin.removeQuickAccount(acct.id);
            new Notice('已移除账号「' + (acct.userName || acct.id) + '」');
            this.display();
          });
        });
      }
    }

    this.renderSpaces(el, s);

    new Setting(el).setHeading().setName('同步设置');
    new Setting(el).setName('目录组织方式').setDesc('切换后会同步更新当前账号列表的默认保存路径：根目录平铺（用户名-知识库名）或按账号建总目录（用户名/用户名-知识库名）。').addDropdown(d=>d.addOption('flat','根目录平铺（默认）').addOption('grouped','按账号建总目录').setValue(s.dirLayout||'flat').onChange(async v=>{s.dirLayout=v;this.plugin.applyDirLayoutToSpaces();await this.plugin.saveSettingsState();this.display();}));
    new Setting(el).setName('下载冲突处理').setDesc('飞书到本地：保留本地修改时遇冲突跳过；按时间处理时较新一方生效；以云端为主时直接用飞书内容覆盖本地修改。').addDropdown(d=>d.addOption('protect','保留本地修改（默认）').addOption('newest','按最后修改时间').addOption('remote','以云端为主（覆盖本地）').setValue(s.conflictPolicy||'protect').onChange(async v=>{s.conflictPolicy=v;await this.plugin.saveData(s);}));
    new Setting(el).setName('推送变更处理').setDesc('本地到飞书：保留远端版本时仅推送新增笔记；覆盖更新时将清空飞书对应文档旧正文并写入本地最新内容（保持原文档链接与子目录不变）。').addDropdown(d=>d.addOption('protect','保留远端版本（默认，仅推新增）').addOption('overwrite','覆盖更新飞书文档（以本地为主）').setValue(s.pushConflictPolicy||'protect').onChange(async v=>{s.pushConflictPolicy=v;await this.plugin.saveData(s);}));
    new Setting(el).setName('增量同步').setDesc('开启后按飞书修改时间跳过未变动文档和文件（省流量）；本地素材缺失时会自动补拉。').addToggle(tg=>tg.setValue(s.fastSkip!==false).onChange(async v=>{s.fastSkip=v;await this.plugin.saveData(s);}));
    new Setting(el).setName('启动时自动同步').setDesc('打开 Obsidian 5 秒后在后台静默同步一次。').addToggle(tg=>tg.setValue(Boolean(s.syncOnStartup)).onChange(async v=>{s.syncOnStartup=v;await this.plugin.saveData(s);}));
    new Setting(el).setName('自动同步').setDesc('按下方间隔在后台静默同步，不弹出打断窗口；有变更或异常时仅在右上角轻提示。').addToggle(tg=>tg.setValue(Boolean(s.autoSync)).onChange(async v=>{s.autoSync=v;await this.plugin.saveData(s);this.plugin.setupAutoSync();}));
    new Setting(el).setName('同步间隔（分钟）').setDesc('自动同步的时间间隔（5–1440 分钟，默认 30）。').addText(t=>t.setPlaceholder('30').setValue(String(s.syncIntervalMin||30)).onChange(async v=>{
      const n=Number(v.trim());
      if(Number.isFinite(n)&&n>=5&&n<=1440){ s.syncIntervalMin=Math.round(n); await this.plugin.saveData(s); this.plugin.setupAutoSync(); }
    }));
    new Setting(el).setName('附件大小限制（MiB）').setDesc('单个图片或附件的下载上限（1–500 MiB，默认 25）。超过上限会跳过并记录在报告中。').addText(t=>t.setPlaceholder('25').setValue(String(this.plugin.getAssetLimit().mb)).onChange(async v=>{
      const n=Number(v.trim());
      if(Number.isFinite(n)&&n>=1&&n<=500){ s.maxAssetMB=Math.round(n); await this.plugin.saveData(s); }
    }));
    new Setting(el).setName('导出任务超时（秒）').setDesc('单个云文档/幻灯片异步导出任务的最长等待时间（30–600 秒，默认 90）。文件较大时可适当调大。').addText(t=>t.setPlaceholder('90').setValue(String(this.plugin.getSlideTimeoutSec())).onChange(async v=>{
      const n=Number(v.trim());
      if(Number.isFinite(n)&&n>=30&&n<=600){ s.slideExportTimeoutSec=Math.round(n); await this.plugin.saveData(s); }
    }));
  }
}

module.exports._test = {safeName, rich, render, safeResponse, Api, encodeAddons, getQuickAuthStatus, getAccountAuthStatus, accountSecretId, makeQrDataUrl, markdownToFeishuBlocks, collectLocalFolderTree, countTreeNodes, scopesForMode, hasWriteScopes, QUICK_SCOPES, QUICK_WRITE_SCOPES, QUICK_SECRET_IDS};



/* Embedded qrcode-generator (MIT) */
var _qrcodeFactory = (function() {
var module = { exports: {} }, exports = module.exports, define = undefined;
//---------------------------------------------------------------------
//
// QR Code Generator for JavaScript
//
// Copyright (c) 2009 Kazuhiko Arase
//
// URL: http://www.d-project.com/
//
// Licensed under the MIT license:
//  http://www.opensource.org/licenses/mit-license.php
//
// The word 'QR Code' is registered trademark of
// DENSO WAVE INCORPORATED
//  http://www.denso-wave.com/qrcode/faqpatent-e.html
//
//---------------------------------------------------------------------

var qrcode = function() {

  //---------------------------------------------------------------------
  // qrcode
  //---------------------------------------------------------------------

  /**
   * qrcode
   * @param typeNumber 1 to 40
   * @param errorCorrectionLevel 'L','M','Q','H'
   */
  var qrcode = function(typeNumber, errorCorrectionLevel) {

    var PAD0 = 0xEC;
    var PAD1 = 0x11;

    var _typeNumber = typeNumber;
    var _errorCorrectionLevel = QRErrorCorrectionLevel[errorCorrectionLevel];
    var _modules = null;
    var _moduleCount = 0;
    var _dataCache = null;
    var _dataList = [];

    var _this = {};

    var makeImpl = function(test, maskPattern) {

      _moduleCount = _typeNumber * 4 + 17;
      _modules = function(moduleCount) {
        var modules = new Array(moduleCount);
        for (var row = 0; row < moduleCount; row += 1) {
          modules[row] = new Array(moduleCount);
          for (var col = 0; col < moduleCount; col += 1) {
            modules[row][col] = null;
          }
        }
        return modules;
      }(_moduleCount);

      setupPositionProbePattern(0, 0);
      setupPositionProbePattern(_moduleCount - 7, 0);
      setupPositionProbePattern(0, _moduleCount - 7);
      setupPositionAdjustPattern();
      setupTimingPattern();
      setupTypeInfo(test, maskPattern);

      if (_typeNumber >= 7) {
        setupTypeNumber(test);
      }

      if (_dataCache == null) {
        _dataCache = createData(_typeNumber, _errorCorrectionLevel, _dataList);
      }

      mapData(_dataCache, maskPattern);
    };

    var setupPositionProbePattern = function(row, col) {

      for (var r = -1; r <= 7; r += 1) {

        if (row + r <= -1 || _moduleCount <= row + r) continue;

        for (var c = -1; c <= 7; c += 1) {

          if (col + c <= -1 || _moduleCount <= col + c) continue;

          if ( (0 <= r && r <= 6 && (c == 0 || c == 6) )
              || (0 <= c && c <= 6 && (r == 0 || r == 6) )
              || (2 <= r && r <= 4 && 2 <= c && c <= 4) ) {
            _modules[row + r][col + c] = true;
          } else {
            _modules[row + r][col + c] = false;
          }
        }
      }
    };

    var getBestMaskPattern = function() {

      var minLostPoint = 0;
      var pattern = 0;

      for (var i = 0; i < 8; i += 1) {

        makeImpl(true, i);

        var lostPoint = QRUtil.getLostPoint(_this);

        if (i == 0 || minLostPoint > lostPoint) {
          minLostPoint = lostPoint;
          pattern = i;
        }
      }

      return pattern;
    };

    var setupTimingPattern = function() {

      for (var r = 8; r < _moduleCount - 8; r += 1) {
        if (_modules[r][6] != null) {
          continue;
        }
        _modules[r][6] = (r % 2 == 0);
      }

      for (var c = 8; c < _moduleCount - 8; c += 1) {
        if (_modules[6][c] != null) {
          continue;
        }
        _modules[6][c] = (c % 2 == 0);
      }
    };

    var setupPositionAdjustPattern = function() {

      var pos = QRUtil.getPatternPosition(_typeNumber);

      for (var i = 0; i < pos.length; i += 1) {

        for (var j = 0; j < pos.length; j += 1) {

          var row = pos[i];
          var col = pos[j];

          if (_modules[row][col] != null) {
            continue;
          }

          for (var r = -2; r <= 2; r += 1) {

            for (var c = -2; c <= 2; c += 1) {

              if (r == -2 || r == 2 || c == -2 || c == 2
                  || (r == 0 && c == 0) ) {
                _modules[row + r][col + c] = true;
              } else {
                _modules[row + r][col + c] = false;
              }
            }
          }
        }
      }
    };

    var setupTypeNumber = function(test) {

      var bits = QRUtil.getBCHTypeNumber(_typeNumber);

      for (var i = 0; i < 18; i += 1) {
        var mod = (!test && ( (bits >> i) & 1) == 1);
        _modules[Math.floor(i / 3)][i % 3 + _moduleCount - 8 - 3] = mod;
      }

      for (var i = 0; i < 18; i += 1) {
        var mod = (!test && ( (bits >> i) & 1) == 1);
        _modules[i % 3 + _moduleCount - 8 - 3][Math.floor(i / 3)] = mod;
      }
    };

    var setupTypeInfo = function(test, maskPattern) {

      var data = (_errorCorrectionLevel << 3) | maskPattern;
      var bits = QRUtil.getBCHTypeInfo(data);

      // vertical
      for (var i = 0; i < 15; i += 1) {

        var mod = (!test && ( (bits >> i) & 1) == 1);

        if (i < 6) {
          _modules[i][8] = mod;
        } else if (i < 8) {
          _modules[i + 1][8] = mod;
        } else {
          _modules[_moduleCount - 15 + i][8] = mod;
        }
      }

      // horizontal
      for (var i = 0; i < 15; i += 1) {

        var mod = (!test && ( (bits >> i) & 1) == 1);

        if (i < 8) {
          _modules[8][_moduleCount - i - 1] = mod;
        } else if (i < 9) {
          _modules[8][15 - i - 1 + 1] = mod;
        } else {
          _modules[8][15 - i - 1] = mod;
        }
      }

      // fixed module
      _modules[_moduleCount - 8][8] = (!test);
    };

    var mapData = function(data, maskPattern) {

      var inc = -1;
      var row = _moduleCount - 1;
      var bitIndex = 7;
      var byteIndex = 0;
      var maskFunc = QRUtil.getMaskFunction(maskPattern);

      for (var col = _moduleCount - 1; col > 0; col -= 2) {

        if (col == 6) col -= 1;

        while (true) {

          for (var c = 0; c < 2; c += 1) {

            if (_modules[row][col - c] == null) {

              var dark = false;

              if (byteIndex < data.length) {
                dark = ( ( (data[byteIndex] >>> bitIndex) & 1) == 1);
              }

              var mask = maskFunc(row, col - c);

              if (mask) {
                dark = !dark;
              }

              _modules[row][col - c] = dark;
              bitIndex -= 1;

              if (bitIndex == -1) {
                byteIndex += 1;
                bitIndex = 7;
              }
            }
          }

          row += inc;

          if (row < 0 || _moduleCount <= row) {
            row -= inc;
            inc = -inc;
            break;
          }
        }
      }
    };

    var createBytes = function(buffer, rsBlocks) {

      var offset = 0;

      var maxDcCount = 0;
      var maxEcCount = 0;

      var dcdata = new Array(rsBlocks.length);
      var ecdata = new Array(rsBlocks.length);

      for (var r = 0; r < rsBlocks.length; r += 1) {

        var dcCount = rsBlocks[r].dataCount;
        var ecCount = rsBlocks[r].totalCount - dcCount;

        maxDcCount = Math.max(maxDcCount, dcCount);
        maxEcCount = Math.max(maxEcCount, ecCount);

        dcdata[r] = new Array(dcCount);

        for (var i = 0; i < dcdata[r].length; i += 1) {
          dcdata[r][i] = 0xff & buffer.getBuffer()[i + offset];
        }
        offset += dcCount;

        var rsPoly = QRUtil.getErrorCorrectPolynomial(ecCount);
        var rawPoly = qrPolynomial(dcdata[r], rsPoly.getLength() - 1);

        var modPoly = rawPoly.mod(rsPoly);
        ecdata[r] = new Array(rsPoly.getLength() - 1);
        for (var i = 0; i < ecdata[r].length; i += 1) {
          var modIndex = i + modPoly.getLength() - ecdata[r].length;
          ecdata[r][i] = (modIndex >= 0)? modPoly.getAt(modIndex) : 0;
        }
      }

      var totalCodeCount = 0;
      for (var i = 0; i < rsBlocks.length; i += 1) {
        totalCodeCount += rsBlocks[i].totalCount;
      }

      var data = new Array(totalCodeCount);
      var index = 0;

      for (var i = 0; i < maxDcCount; i += 1) {
        for (var r = 0; r < rsBlocks.length; r += 1) {
          if (i < dcdata[r].length) {
            data[index] = dcdata[r][i];
            index += 1;
          }
        }
      }

      for (var i = 0; i < maxEcCount; i += 1) {
        for (var r = 0; r < rsBlocks.length; r += 1) {
          if (i < ecdata[r].length) {
            data[index] = ecdata[r][i];
            index += 1;
          }
        }
      }

      return data;
    };

    var createData = function(typeNumber, errorCorrectionLevel, dataList) {

      var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, errorCorrectionLevel);

      var buffer = qrBitBuffer();

      for (var i = 0; i < dataList.length; i += 1) {
        var data = dataList[i];
        buffer.put(data.getMode(), 4);
        buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );
        data.write(buffer);
      }

      // calc num max data.
      var totalDataCount = 0;
      for (var i = 0; i < rsBlocks.length; i += 1) {
        totalDataCount += rsBlocks[i].dataCount;
      }

      if (buffer.getLengthInBits() > totalDataCount * 8) {
        throw 'code length overflow. ('
          + buffer.getLengthInBits()
          + '>'
          + totalDataCount * 8
          + ')';
      }

      // end code
      if (buffer.getLengthInBits() + 4 <= totalDataCount * 8) {
        buffer.put(0, 4);
      }

      // padding
      while (buffer.getLengthInBits() % 8 != 0) {
        buffer.putBit(false);
      }

      // padding
      while (true) {

        if (buffer.getLengthInBits() >= totalDataCount * 8) {
          break;
        }
        buffer.put(PAD0, 8);

        if (buffer.getLengthInBits() >= totalDataCount * 8) {
          break;
        }
        buffer.put(PAD1, 8);
      }

      return createBytes(buffer, rsBlocks);
    };

    _this.addData = function(data, mode) {

      mode = mode || 'Byte';

      var newData = null;

      switch(mode) {
      case 'Numeric' :
        newData = qrNumber(data);
        break;
      case 'Alphanumeric' :
        newData = qrAlphaNum(data);
        break;
      case 'Byte' :
        newData = qr8BitByte(data);
        break;
      case 'Kanji' :
        newData = qrKanji(data);
        break;
      default :
        throw 'mode:' + mode;
      }

      _dataList.push(newData);
      _dataCache = null;
    };

    _this.isDark = function(row, col) {
      if (row < 0 || _moduleCount <= row || col < 0 || _moduleCount <= col) {
        throw row + ',' + col;
      }
      return _modules[row][col];
    };

    _this.getModuleCount = function() {
      return _moduleCount;
    };

    _this.make = function() {
      if (_typeNumber < 1) {
        var typeNumber = 1;

        for (; typeNumber < 40; typeNumber++) {
          var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, _errorCorrectionLevel);
          var buffer = qrBitBuffer();

          for (var i = 0; i < _dataList.length; i++) {
            var data = _dataList[i];
            buffer.put(data.getMode(), 4);
            buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );
            data.write(buffer);
          }

          var totalDataCount = 0;
          for (var i = 0; i < rsBlocks.length; i++) {
            totalDataCount += rsBlocks[i].dataCount;
          }

          if (buffer.getLengthInBits() <= totalDataCount * 8) {
            break;
          }
        }

        _typeNumber = typeNumber;
      }

      makeImpl(false, getBestMaskPattern() );
    };

    _this.createTableTag = function(cellSize, margin) {

      cellSize = cellSize || 2;
      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

      var qrHtml = '';

      qrHtml += '<table style="';
      qrHtml += ' border-width: 0px; border-style: none;';
      qrHtml += ' border-collapse: collapse;';
      qrHtml += ' padding: 0px; margin: ' + margin + 'px;';
      qrHtml += '">';
      qrHtml += '<tbody>';

      for (var r = 0; r < _this.getModuleCount(); r += 1) {

        qrHtml += '<tr>';

        for (var c = 0; c < _this.getModuleCount(); c += 1) {
          qrHtml += '<td style="';
          qrHtml += ' border-width: 0px; border-style: none;';
          qrHtml += ' border-collapse: collapse;';
          qrHtml += ' padding: 0px; margin: 0px;';
          qrHtml += ' width: ' + cellSize + 'px;';
          qrHtml += ' height: ' + cellSize + 'px;';
          qrHtml += ' background-color: ';
          qrHtml += _this.isDark(r, c)? '#000000' : '#ffffff';
          qrHtml += ';';
          qrHtml += '"/>';
        }

        qrHtml += '</tr>';
      }

      qrHtml += '</tbody>';
      qrHtml += '</table>';

      return qrHtml;
    };

    _this.createSvgTag = function(cellSize, margin, alt, title) {

      var opts = {};
      if (typeof arguments[0] == 'object') {
        // Called by options.
        opts = arguments[0];
        // overwrite cellSize and margin.
        cellSize = opts.cellSize;
        margin = opts.margin;
        alt = opts.alt;
        title = opts.title;
      }

      cellSize = cellSize || 2;
      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

      // Compose alt property surrogate
      alt = (typeof alt === 'string') ? {text: alt} : alt || {};
      alt.text = alt.text || null;
      alt.id = (alt.text) ? alt.id || 'qrcode-description' : null;

      // Compose title property surrogate
      title = (typeof title === 'string') ? {text: title} : title || {};
      title.text = title.text || null;
      title.id = (title.text) ? title.id || 'qrcode-title' : null;

      var size = _this.getModuleCount() * cellSize + margin * 2;
      var c, mc, r, mr, qrSvg='', rect;

      rect = 'l' + cellSize + ',0 0,' + cellSize +
        ' -' + cellSize + ',0 0,-' + cellSize + 'z ';

      qrSvg += '<svg version="1.1" xmlns="http://www.w3.org/2000/svg"';
      qrSvg += !opts.scalable ? ' width="' + size + 'px" height="' + size + 'px"' : '';
      qrSvg += ' viewBox="0 0 ' + size + ' ' + size + '" ';
      qrSvg += ' preserveAspectRatio="xMinYMin meet"';
      qrSvg += (title.text || alt.text) ? ' role="img" aria-labelledby="' +
          escapeXml([title.id, alt.id].join(' ').trim() ) + '"' : '';
      qrSvg += '>';
      qrSvg += (title.text) ? '<title id="' + escapeXml(title.id) + '">' +
          escapeXml(title.text) + '</title>' : '';
      qrSvg += (alt.text) ? '<description id="' + escapeXml(alt.id) + '">' +
          escapeXml(alt.text) + '</description>' : '';
      qrSvg += '<rect width="100%" height="100%" fill="white" cx="0" cy="0"/>';
      qrSvg += '<path d="';

      for (r = 0; r < _this.getModuleCount(); r += 1) {
        mr = r * cellSize + margin;
        for (c = 0; c < _this.getModuleCount(); c += 1) {
          if (_this.isDark(r, c) ) {
            mc = c*cellSize+margin;
            qrSvg += 'M' + mc + ',' + mr + rect;
          }
        }
      }

      qrSvg += '" stroke="transparent" fill="black"/>';
      qrSvg += '</svg>';

      return qrSvg;
    };

    _this.createDataURL = function(cellSize, margin) {

      cellSize = cellSize || 2;
      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

      var size = _this.getModuleCount() * cellSize + margin * 2;
      var min = margin;
      var max = size - margin;

      return createDataURL(size, size, function(x, y) {
        if (min <= x && x < max && min <= y && y < max) {
          var c = Math.floor( (x - min) / cellSize);
          var r = Math.floor( (y - min) / cellSize);
          return _this.isDark(r, c)? 0 : 1;
        } else {
          return 1;
        }
      } );
    };

    _this.createImgTag = function(cellSize, margin, alt) {

      cellSize = cellSize || 2;
      margin = (typeof margin == 'undefined')? cellSize * 4 : margin;

      var size = _this.getModuleCount() * cellSize + margin * 2;

      var img = '';
      img += '<img';
      img += '\u0020src="';
      img += _this.createDataURL(cellSize, margin);
      img += '"';
      img += '\u0020width="';
      img += size;
      img += '"';
      img += '\u0020height="';
      img += size;
      img += '"';
      if (alt) {
        img += '\u0020alt="';
        img += escapeXml(alt);
        img += '"';
      }
      img += '/>';

      return img;
    };

    var escapeXml = function(s) {
      var escaped = '';
      for (var i = 0; i < s.length; i += 1) {
        var c = s.charAt(i);
        switch(c) {
        case '<': escaped += '&lt;'; break;
        case '>': escaped += '&gt;'; break;
        case '&': escaped += '&amp;'; break;
        case '"': escaped += '&quot;'; break;
        default : escaped += c; break;
        }
      }
      return escaped;
    };

    var _createHalfASCII = function(margin) {
      var cellSize = 1;
      margin = (typeof margin == 'undefined')? cellSize * 2 : margin;

      var size = _this.getModuleCount() * cellSize + margin * 2;
      var min = margin;
      var max = size - margin;

      var y, x, r1, r2, p;

      var blocks = {
        '██': '█',
        '█ ': '▀',
        ' █': '▄',
        '  ': ' '
      };

      var blocksLastLineNoMargin = {
        '██': '▀',
        '█ ': '▀',
        ' █': ' ',
        '  ': ' '
      };

      var ascii = '';
      for (y = 0; y < size; y += 2) {
        r1 = Math.floor((y - min) / cellSize);
        r2 = Math.floor((y + 1 - min) / cellSize);
        for (x = 0; x < size; x += 1) {
          p = '█';

          if (min <= x && x < max && min <= y && y < max && _this.isDark(r1, Math.floor((x - min) / cellSize))) {
            p = ' ';
          }

          if (min <= x && x < max && min <= y+1 && y+1 < max && _this.isDark(r2, Math.floor((x - min) / cellSize))) {
            p += ' ';
          }
          else {
            p += '█';
          }

          // Output 2 characters per pixel, to create full square. 1 character per pixels gives only half width of square.
          ascii += (margin < 1 && y+1 >= max) ? blocksLastLineNoMargin[p] : blocks[p];
        }

        ascii += '\n';
      }

      if (size % 2 && margin > 0) {
        return ascii.substring(0, ascii.length - size - 1) + Array(size+1).join('▀');
      }

      return ascii.substring(0, ascii.length-1);
    };

    _this.createASCII = function(cellSize, margin) {
      cellSize = cellSize || 1;

      if (cellSize < 2) {
        return _createHalfASCII(margin);
      }

      cellSize -= 1;
      margin = (typeof margin == 'undefined')? cellSize * 2 : margin;

      var size = _this.getModuleCount() * cellSize + margin * 2;
      var min = margin;
      var max = size - margin;

      var y, x, r, p;

      var white = Array(cellSize+1).join('██');
      var black = Array(cellSize+1).join('  ');

      var ascii = '';
      var line = '';
      for (y = 0; y < size; y += 1) {
        r = Math.floor( (y - min) / cellSize);
        line = '';
        for (x = 0; x < size; x += 1) {
          p = 1;

          if (min <= x && x < max && min <= y && y < max && _this.isDark(r, Math.floor((x - min) / cellSize))) {
            p = 0;
          }

          // Output 2 characters per pixel, to create full square. 1 character per pixels gives only half width of square.
          line += p ? white : black;
        }

        for (r = 0; r < cellSize; r += 1) {
          ascii += line + '\n';
        }
      }

      return ascii.substring(0, ascii.length-1);
    };

    _this.renderTo2dContext = function(context, cellSize) {
      cellSize = cellSize || 2;
      var length = _this.getModuleCount();
      for (var row = 0; row < length; row++) {
        for (var col = 0; col < length; col++) {
          context.fillStyle = _this.isDark(row, col) ? 'black' : 'white';
          context.fillRect(col * cellSize, row * cellSize, cellSize, cellSize);
        }
      }
    }

    return _this;
  };

  //---------------------------------------------------------------------
  // qrcode.stringToBytes
  //---------------------------------------------------------------------

  qrcode.stringToBytesFuncs = {
    'default' : function(s) {
      var bytes = [];
      for (var i = 0; i < s.length; i += 1) {
        var c = s.charCodeAt(i);
        bytes.push(c & 0xff);
      }
      return bytes;
    }
  };

  qrcode.stringToBytes = qrcode.stringToBytesFuncs['default'];

  //---------------------------------------------------------------------
  // qrcode.createStringToBytes
  //---------------------------------------------------------------------

  /**
   * @param unicodeData base64 string of byte array.
   * [16bit Unicode],[16bit Bytes], ...
   * @param numChars
   */
  qrcode.createStringToBytes = function(unicodeData, numChars) {

    // create conversion map.

    var unicodeMap = function() {

      var bin = base64DecodeInputStream(unicodeData);
      var read = function() {
        var b = bin.read();
        if (b == -1) throw 'eof';
        return b;
      };

      var count = 0;
      var unicodeMap = {};
      while (true) {
        var b0 = bin.read();
        if (b0 == -1) break;
        var b1 = read();
        var b2 = read();
        var b3 = read();
        var k = String.fromCharCode( (b0 << 8) | b1);
        var v = (b2 << 8) | b3;
        unicodeMap[k] = v;
        count += 1;
      }
      if (count != numChars) {
        throw count + ' != ' + numChars;
      }

      return unicodeMap;
    }();

    var unknownChar = '?'.charCodeAt(0);

    return function(s) {
      var bytes = [];
      for (var i = 0; i < s.length; i += 1) {
        var c = s.charCodeAt(i);
        if (c < 128) {
          bytes.push(c);
        } else {
          var b = unicodeMap[s.charAt(i)];
          if (typeof b == 'number') {
            if ( (b & 0xff) == b) {
              // 1byte
              bytes.push(b);
            } else {
              // 2bytes
              bytes.push(b >>> 8);
              bytes.push(b & 0xff);
            }
          } else {
            bytes.push(unknownChar);
          }
        }
      }
      return bytes;
    };
  };

  //---------------------------------------------------------------------
  // QRMode
  //---------------------------------------------------------------------

  var QRMode = {
    MODE_NUMBER :    1 << 0,
    MODE_ALPHA_NUM : 1 << 1,
    MODE_8BIT_BYTE : 1 << 2,
    MODE_KANJI :     1 << 3
  };

  //---------------------------------------------------------------------
  // QRErrorCorrectionLevel
  //---------------------------------------------------------------------

  var QRErrorCorrectionLevel = {
    L : 1,
    M : 0,
    Q : 3,
    H : 2
  };

  //---------------------------------------------------------------------
  // QRMaskPattern
  //---------------------------------------------------------------------

  var QRMaskPattern = {
    PATTERN000 : 0,
    PATTERN001 : 1,
    PATTERN010 : 2,
    PATTERN011 : 3,
    PATTERN100 : 4,
    PATTERN101 : 5,
    PATTERN110 : 6,
    PATTERN111 : 7
  };

  //---------------------------------------------------------------------
  // QRUtil
  //---------------------------------------------------------------------

  var QRUtil = function() {

    var PATTERN_POSITION_TABLE = [
      [],
      [6, 18],
      [6, 22],
      [6, 26],
      [6, 30],
      [6, 34],
      [6, 22, 38],
      [6, 24, 42],
      [6, 26, 46],
      [6, 28, 50],
      [6, 30, 54],
      [6, 32, 58],
      [6, 34, 62],
      [6, 26, 46, 66],
      [6, 26, 48, 70],
      [6, 26, 50, 74],
      [6, 30, 54, 78],
      [6, 30, 56, 82],
      [6, 30, 58, 86],
      [6, 34, 62, 90],
      [6, 28, 50, 72, 94],
      [6, 26, 50, 74, 98],
      [6, 30, 54, 78, 102],
      [6, 28, 54, 80, 106],
      [6, 32, 58, 84, 110],
      [6, 30, 58, 86, 114],
      [6, 34, 62, 90, 118],
      [6, 26, 50, 74, 98, 122],
      [6, 30, 54, 78, 102, 126],
      [6, 26, 52, 78, 104, 130],
      [6, 30, 56, 82, 108, 134],
      [6, 34, 60, 86, 112, 138],
      [6, 30, 58, 86, 114, 142],
      [6, 34, 62, 90, 118, 146],
      [6, 30, 54, 78, 102, 126, 150],
      [6, 24, 50, 76, 102, 128, 154],
      [6, 28, 54, 80, 106, 132, 158],
      [6, 32, 58, 84, 110, 136, 162],
      [6, 26, 54, 82, 110, 138, 166],
      [6, 30, 58, 86, 114, 142, 170]
    ];
    var G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | (1 << 0);
    var G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | (1 << 0);
    var G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);

    var _this = {};

    var getBCHDigit = function(data) {
      var digit = 0;
      while (data != 0) {
        digit += 1;
        data >>>= 1;
      }
      return digit;
    };

    _this.getBCHTypeInfo = function(data) {
      var d = data << 10;
      while (getBCHDigit(d) - getBCHDigit(G15) >= 0) {
        d ^= (G15 << (getBCHDigit(d) - getBCHDigit(G15) ) );
      }
      return ( (data << 10) | d) ^ G15_MASK;
    };

    _this.getBCHTypeNumber = function(data) {
      var d = data << 12;
      while (getBCHDigit(d) - getBCHDigit(G18) >= 0) {
        d ^= (G18 << (getBCHDigit(d) - getBCHDigit(G18) ) );
      }
      return (data << 12) | d;
    };

    _this.getPatternPosition = function(typeNumber) {
      return PATTERN_POSITION_TABLE[typeNumber - 1];
    };

    _this.getMaskFunction = function(maskPattern) {

      switch (maskPattern) {

      case QRMaskPattern.PATTERN000 :
        return function(i, j) { return (i + j) % 2 == 0; };
      case QRMaskPattern.PATTERN001 :
        return function(i, j) { return i % 2 == 0; };
      case QRMaskPattern.PATTERN010 :
        return function(i, j) { return j % 3 == 0; };
      case QRMaskPattern.PATTERN011 :
        return function(i, j) { return (i + j) % 3 == 0; };
      case QRMaskPattern.PATTERN100 :
        return function(i, j) { return (Math.floor(i / 2) + Math.floor(j / 3) ) % 2 == 0; };
      case QRMaskPattern.PATTERN101 :
        return function(i, j) { return (i * j) % 2 + (i * j) % 3 == 0; };
      case QRMaskPattern.PATTERN110 :
        return function(i, j) { return ( (i * j) % 2 + (i * j) % 3) % 2 == 0; };
      case QRMaskPattern.PATTERN111 :
        return function(i, j) { return ( (i * j) % 3 + (i + j) % 2) % 2 == 0; };

      default :
        throw 'bad maskPattern:' + maskPattern;
      }
    };

    _this.getErrorCorrectPolynomial = function(errorCorrectLength) {
      var a = qrPolynomial([1], 0);
      for (var i = 0; i < errorCorrectLength; i += 1) {
        a = a.multiply(qrPolynomial([1, QRMath.gexp(i)], 0) );
      }
      return a;
    };

    _this.getLengthInBits = function(mode, type) {

      if (1 <= type && type < 10) {

        // 1 - 9

        switch(mode) {
        case QRMode.MODE_NUMBER    : return 10;
        case QRMode.MODE_ALPHA_NUM : return 9;
        case QRMode.MODE_8BIT_BYTE : return 8;
        case QRMode.MODE_KANJI     : return 8;
        default :
          throw 'mode:' + mode;
        }

      } else if (type < 27) {

        // 10 - 26

        switch(mode) {
        case QRMode.MODE_NUMBER    : return 12;
        case QRMode.MODE_ALPHA_NUM : return 11;
        case QRMode.MODE_8BIT_BYTE : return 16;
        case QRMode.MODE_KANJI     : return 10;
        default :
          throw 'mode:' + mode;
        }

      } else if (type < 41) {

        // 27 - 40

        switch(mode) {
        case QRMode.MODE_NUMBER    : return 14;
        case QRMode.MODE_ALPHA_NUM : return 13;
        case QRMode.MODE_8BIT_BYTE : return 16;
        case QRMode.MODE_KANJI     : return 12;
        default :
          throw 'mode:' + mode;
        }

      } else {
        throw 'type:' + type;
      }
    };

    _this.getLostPoint = function(qrcode) {

      var moduleCount = qrcode.getModuleCount();

      var lostPoint = 0;

      // LEVEL1

      for (var row = 0; row < moduleCount; row += 1) {
        for (var col = 0; col < moduleCount; col += 1) {

          var sameCount = 0;
          var dark = qrcode.isDark(row, col);

          for (var r = -1; r <= 1; r += 1) {

            if (row + r < 0 || moduleCount <= row + r) {
              continue;
            }

            for (var c = -1; c <= 1; c += 1) {

              if (col + c < 0 || moduleCount <= col + c) {
                continue;
              }

              if (r == 0 && c == 0) {
                continue;
              }

              if (dark == qrcode.isDark(row + r, col + c) ) {
                sameCount += 1;
              }
            }
          }

          if (sameCount > 5) {
            lostPoint += (3 + sameCount - 5);
          }
        }
      };

      // LEVEL2

      for (var row = 0; row < moduleCount - 1; row += 1) {
        for (var col = 0; col < moduleCount - 1; col += 1) {
          var count = 0;
          if (qrcode.isDark(row, col) ) count += 1;
          if (qrcode.isDark(row + 1, col) ) count += 1;
          if (qrcode.isDark(row, col + 1) ) count += 1;
          if (qrcode.isDark(row + 1, col + 1) ) count += 1;
          if (count == 0 || count == 4) {
            lostPoint += 3;
          }
        }
      }

      // LEVEL3

      for (var row = 0; row < moduleCount; row += 1) {
        for (var col = 0; col < moduleCount - 6; col += 1) {
          if (qrcode.isDark(row, col)
              && !qrcode.isDark(row, col + 1)
              &&  qrcode.isDark(row, col + 2)
              &&  qrcode.isDark(row, col + 3)
              &&  qrcode.isDark(row, col + 4)
              && !qrcode.isDark(row, col + 5)
              &&  qrcode.isDark(row, col + 6) ) {
            lostPoint += 40;
          }
        }
      }

      for (var col = 0; col < moduleCount; col += 1) {
        for (var row = 0; row < moduleCount - 6; row += 1) {
          if (qrcode.isDark(row, col)
              && !qrcode.isDark(row + 1, col)
              &&  qrcode.isDark(row + 2, col)
              &&  qrcode.isDark(row + 3, col)
              &&  qrcode.isDark(row + 4, col)
              && !qrcode.isDark(row + 5, col)
              &&  qrcode.isDark(row + 6, col) ) {
            lostPoint += 40;
          }
        }
      }

      // LEVEL4

      var darkCount = 0;

      for (var col = 0; col < moduleCount; col += 1) {
        for (var row = 0; row < moduleCount; row += 1) {
          if (qrcode.isDark(row, col) ) {
            darkCount += 1;
          }
        }
      }

      var ratio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;
      lostPoint += ratio * 10;

      return lostPoint;
    };

    return _this;
  }();

  //---------------------------------------------------------------------
  // QRMath
  //---------------------------------------------------------------------

  var QRMath = function() {

    var EXP_TABLE = new Array(256);
    var LOG_TABLE = new Array(256);

    // initialize tables
    for (var i = 0; i < 8; i += 1) {
      EXP_TABLE[i] = 1 << i;
    }
    for (var i = 8; i < 256; i += 1) {
      EXP_TABLE[i] = EXP_TABLE[i - 4]
        ^ EXP_TABLE[i - 5]
        ^ EXP_TABLE[i - 6]
        ^ EXP_TABLE[i - 8];
    }
    for (var i = 0; i < 255; i += 1) {
      LOG_TABLE[EXP_TABLE[i] ] = i;
    }

    var _this = {};

    _this.glog = function(n) {

      if (n < 1) {
        throw 'glog(' + n + ')';
      }

      return LOG_TABLE[n];
    };

    _this.gexp = function(n) {

      while (n < 0) {
        n += 255;
      }

      while (n >= 256) {
        n -= 255;
      }

      return EXP_TABLE[n];
    };

    return _this;
  }();

  //---------------------------------------------------------------------
  // qrPolynomial
  //---------------------------------------------------------------------

  function qrPolynomial(num, shift) {

    if (typeof num.length == 'undefined') {
      throw num.length + '/' + shift;
    }

    var _num = function() {
      var offset = 0;
      while (offset < num.length && num[offset] == 0) {
        offset += 1;
      }
      var _num = new Array(num.length - offset + shift);
      for (var i = 0; i < num.length - offset; i += 1) {
        _num[i] = num[i + offset];
      }
      return _num;
    }();

    var _this = {};

    _this.getAt = function(index) {
      return _num[index];
    };

    _this.getLength = function() {
      return _num.length;
    };

    _this.multiply = function(e) {

      var num = new Array(_this.getLength() + e.getLength() - 1);

      for (var i = 0; i < _this.getLength(); i += 1) {
        for (var j = 0; j < e.getLength(); j += 1) {
          num[i + j] ^= QRMath.gexp(QRMath.glog(_this.getAt(i) ) + QRMath.glog(e.getAt(j) ) );
        }
      }

      return qrPolynomial(num, 0);
    };

    _this.mod = function(e) {

      if (_this.getLength() - e.getLength() < 0) {
        return _this;
      }

      var ratio = QRMath.glog(_this.getAt(0) ) - QRMath.glog(e.getAt(0) );

      var num = new Array(_this.getLength() );
      for (var i = 0; i < _this.getLength(); i += 1) {
        num[i] = _this.getAt(i);
      }

      for (var i = 0; i < e.getLength(); i += 1) {
        num[i] ^= QRMath.gexp(QRMath.glog(e.getAt(i) ) + ratio);
      }

      // recursive call
      return qrPolynomial(num, 0).mod(e);
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // QRRSBlock
  //---------------------------------------------------------------------

  var QRRSBlock = function() {

    var RS_BLOCK_TABLE = [

      // L
      // M
      // Q
      // H

      // 1
      [1, 26, 19],
      [1, 26, 16],
      [1, 26, 13],
      [1, 26, 9],

      // 2
      [1, 44, 34],
      [1, 44, 28],
      [1, 44, 22],
      [1, 44, 16],

      // 3
      [1, 70, 55],
      [1, 70, 44],
      [2, 35, 17],
      [2, 35, 13],

      // 4
      [1, 100, 80],
      [2, 50, 32],
      [2, 50, 24],
      [4, 25, 9],

      // 5
      [1, 134, 108],
      [2, 67, 43],
      [2, 33, 15, 2, 34, 16],
      [2, 33, 11, 2, 34, 12],

      // 6
      [2, 86, 68],
      [4, 43, 27],
      [4, 43, 19],
      [4, 43, 15],

      // 7
      [2, 98, 78],
      [4, 49, 31],
      [2, 32, 14, 4, 33, 15],
      [4, 39, 13, 1, 40, 14],

      // 8
      [2, 121, 97],
      [2, 60, 38, 2, 61, 39],
      [4, 40, 18, 2, 41, 19],
      [4, 40, 14, 2, 41, 15],

      // 9
      [2, 146, 116],
      [3, 58, 36, 2, 59, 37],
      [4, 36, 16, 4, 37, 17],
      [4, 36, 12, 4, 37, 13],

      // 10
      [2, 86, 68, 2, 87, 69],
      [4, 69, 43, 1, 70, 44],
      [6, 43, 19, 2, 44, 20],
      [6, 43, 15, 2, 44, 16],

      // 11
      [4, 101, 81],
      [1, 80, 50, 4, 81, 51],
      [4, 50, 22, 4, 51, 23],
      [3, 36, 12, 8, 37, 13],

      // 12
      [2, 116, 92, 2, 117, 93],
      [6, 58, 36, 2, 59, 37],
      [4, 46, 20, 6, 47, 21],
      [7, 42, 14, 4, 43, 15],

      // 13
      [4, 133, 107],
      [8, 59, 37, 1, 60, 38],
      [8, 44, 20, 4, 45, 21],
      [12, 33, 11, 4, 34, 12],

      // 14
      [3, 145, 115, 1, 146, 116],
      [4, 64, 40, 5, 65, 41],
      [11, 36, 16, 5, 37, 17],
      [11, 36, 12, 5, 37, 13],

      // 15
      [5, 109, 87, 1, 110, 88],
      [5, 65, 41, 5, 66, 42],
      [5, 54, 24, 7, 55, 25],
      [11, 36, 12, 7, 37, 13],

      // 16
      [5, 122, 98, 1, 123, 99],
      [7, 73, 45, 3, 74, 46],
      [15, 43, 19, 2, 44, 20],
      [3, 45, 15, 13, 46, 16],

      // 17
      [1, 135, 107, 5, 136, 108],
      [10, 74, 46, 1, 75, 47],
      [1, 50, 22, 15, 51, 23],
      [2, 42, 14, 17, 43, 15],

      // 18
      [5, 150, 120, 1, 151, 121],
      [9, 69, 43, 4, 70, 44],
      [17, 50, 22, 1, 51, 23],
      [2, 42, 14, 19, 43, 15],

      // 19
      [3, 141, 113, 4, 142, 114],
      [3, 70, 44, 11, 71, 45],
      [17, 47, 21, 4, 48, 22],
      [9, 39, 13, 16, 40, 14],

      // 20
      [3, 135, 107, 5, 136, 108],
      [3, 67, 41, 13, 68, 42],
      [15, 54, 24, 5, 55, 25],
      [15, 43, 15, 10, 44, 16],

      // 21
      [4, 144, 116, 4, 145, 117],
      [17, 68, 42],
      [17, 50, 22, 6, 51, 23],
      [19, 46, 16, 6, 47, 17],

      // 22
      [2, 139, 111, 7, 140, 112],
      [17, 74, 46],
      [7, 54, 24, 16, 55, 25],
      [34, 37, 13],

      // 23
      [4, 151, 121, 5, 152, 122],
      [4, 75, 47, 14, 76, 48],
      [11, 54, 24, 14, 55, 25],
      [16, 45, 15, 14, 46, 16],

      // 24
      [6, 147, 117, 4, 148, 118],
      [6, 73, 45, 14, 74, 46],
      [11, 54, 24, 16, 55, 25],
      [30, 46, 16, 2, 47, 17],

      // 25
      [8, 132, 106, 4, 133, 107],
      [8, 75, 47, 13, 76, 48],
      [7, 54, 24, 22, 55, 25],
      [22, 45, 15, 13, 46, 16],

      // 26
      [10, 142, 114, 2, 143, 115],
      [19, 74, 46, 4, 75, 47],
      [28, 50, 22, 6, 51, 23],
      [33, 46, 16, 4, 47, 17],

      // 27
      [8, 152, 122, 4, 153, 123],
      [22, 73, 45, 3, 74, 46],
      [8, 53, 23, 26, 54, 24],
      [12, 45, 15, 28, 46, 16],

      // 28
      [3, 147, 117, 10, 148, 118],
      [3, 73, 45, 23, 74, 46],
      [4, 54, 24, 31, 55, 25],
      [11, 45, 15, 31, 46, 16],

      // 29
      [7, 146, 116, 7, 147, 117],
      [21, 73, 45, 7, 74, 46],
      [1, 53, 23, 37, 54, 24],
      [19, 45, 15, 26, 46, 16],

      // 30
      [5, 145, 115, 10, 146, 116],
      [19, 75, 47, 10, 76, 48],
      [15, 54, 24, 25, 55, 25],
      [23, 45, 15, 25, 46, 16],

      // 31
      [13, 145, 115, 3, 146, 116],
      [2, 74, 46, 29, 75, 47],
      [42, 54, 24, 1, 55, 25],
      [23, 45, 15, 28, 46, 16],

      // 32
      [17, 145, 115],
      [10, 74, 46, 23, 75, 47],
      [10, 54, 24, 35, 55, 25],
      [19, 45, 15, 35, 46, 16],

      // 33
      [17, 145, 115, 1, 146, 116],
      [14, 74, 46, 21, 75, 47],
      [29, 54, 24, 19, 55, 25],
      [11, 45, 15, 46, 46, 16],

      // 34
      [13, 145, 115, 6, 146, 116],
      [14, 74, 46, 23, 75, 47],
      [44, 54, 24, 7, 55, 25],
      [59, 46, 16, 1, 47, 17],

      // 35
      [12, 151, 121, 7, 152, 122],
      [12, 75, 47, 26, 76, 48],
      [39, 54, 24, 14, 55, 25],
      [22, 45, 15, 41, 46, 16],

      // 36
      [6, 151, 121, 14, 152, 122],
      [6, 75, 47, 34, 76, 48],
      [46, 54, 24, 10, 55, 25],
      [2, 45, 15, 64, 46, 16],

      // 37
      [17, 152, 122, 4, 153, 123],
      [29, 74, 46, 14, 75, 47],
      [49, 54, 24, 10, 55, 25],
      [24, 45, 15, 46, 46, 16],

      // 38
      [4, 152, 122, 18, 153, 123],
      [13, 74, 46, 32, 75, 47],
      [48, 54, 24, 14, 55, 25],
      [42, 45, 15, 32, 46, 16],

      // 39
      [20, 147, 117, 4, 148, 118],
      [40, 75, 47, 7, 76, 48],
      [43, 54, 24, 22, 55, 25],
      [10, 45, 15, 67, 46, 16],

      // 40
      [19, 148, 118, 6, 149, 119],
      [18, 75, 47, 31, 76, 48],
      [34, 54, 24, 34, 55, 25],
      [20, 45, 15, 61, 46, 16]
    ];

    var qrRSBlock = function(totalCount, dataCount) {
      var _this = {};
      _this.totalCount = totalCount;
      _this.dataCount = dataCount;
      return _this;
    };

    var _this = {};

    var getRsBlockTable = function(typeNumber, errorCorrectionLevel) {

      switch(errorCorrectionLevel) {
      case QRErrorCorrectionLevel.L :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 0];
      case QRErrorCorrectionLevel.M :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 1];
      case QRErrorCorrectionLevel.Q :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 2];
      case QRErrorCorrectionLevel.H :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 3];
      default :
        return undefined;
      }
    };

    _this.getRSBlocks = function(typeNumber, errorCorrectionLevel) {

      var rsBlock = getRsBlockTable(typeNumber, errorCorrectionLevel);

      if (typeof rsBlock == 'undefined') {
        throw 'bad rs block @ typeNumber:' + typeNumber +
            '/errorCorrectionLevel:' + errorCorrectionLevel;
      }

      var length = rsBlock.length / 3;

      var list = [];

      for (var i = 0; i < length; i += 1) {

        var count = rsBlock[i * 3 + 0];
        var totalCount = rsBlock[i * 3 + 1];
        var dataCount = rsBlock[i * 3 + 2];

        for (var j = 0; j < count; j += 1) {
          list.push(qrRSBlock(totalCount, dataCount) );
        }
      }

      return list;
    };

    return _this;
  }();

  //---------------------------------------------------------------------
  // qrBitBuffer
  //---------------------------------------------------------------------

  var qrBitBuffer = function() {

    var _buffer = [];
    var _length = 0;

    var _this = {};

    _this.getBuffer = function() {
      return _buffer;
    };

    _this.getAt = function(index) {
      var bufIndex = Math.floor(index / 8);
      return ( (_buffer[bufIndex] >>> (7 - index % 8) ) & 1) == 1;
    };

    _this.put = function(num, length) {
      for (var i = 0; i < length; i += 1) {
        _this.putBit( ( (num >>> (length - i - 1) ) & 1) == 1);
      }
    };

    _this.getLengthInBits = function() {
      return _length;
    };

    _this.putBit = function(bit) {

      var bufIndex = Math.floor(_length / 8);
      if (_buffer.length <= bufIndex) {
        _buffer.push(0);
      }

      if (bit) {
        _buffer[bufIndex] |= (0x80 >>> (_length % 8) );
      }

      _length += 1;
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // qrNumber
  //---------------------------------------------------------------------

  var qrNumber = function(data) {

    var _mode = QRMode.MODE_NUMBER;
    var _data = data;

    var _this = {};

    _this.getMode = function() {
      return _mode;
    };

    _this.getLength = function(buffer) {
      return _data.length;
    };

    _this.write = function(buffer) {

      var data = _data;

      var i = 0;

      while (i + 2 < data.length) {
        buffer.put(strToNum(data.substring(i, i + 3) ), 10);
        i += 3;
      }

      if (i < data.length) {
        if (data.length - i == 1) {
          buffer.put(strToNum(data.substring(i, i + 1) ), 4);
        } else if (data.length - i == 2) {
          buffer.put(strToNum(data.substring(i, i + 2) ), 7);
        }
      }
    };

    var strToNum = function(s) {
      var num = 0;
      for (var i = 0; i < s.length; i += 1) {
        num = num * 10 + chatToNum(s.charAt(i) );
      }
      return num;
    };

    var chatToNum = function(c) {
      if ('0' <= c && c <= '9') {
        return c.charCodeAt(0) - '0'.charCodeAt(0);
      }
      throw 'illegal char :' + c;
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // qrAlphaNum
  //---------------------------------------------------------------------

  var qrAlphaNum = function(data) {

    var _mode = QRMode.MODE_ALPHA_NUM;
    var _data = data;

    var _this = {};

    _this.getMode = function() {
      return _mode;
    };

    _this.getLength = function(buffer) {
      return _data.length;
    };

    _this.write = function(buffer) {

      var s = _data;

      var i = 0;

      while (i + 1 < s.length) {
        buffer.put(
          getCode(s.charAt(i) ) * 45 +
          getCode(s.charAt(i + 1) ), 11);
        i += 2;
      }

      if (i < s.length) {
        buffer.put(getCode(s.charAt(i) ), 6);
      }
    };

    var getCode = function(c) {

      if ('0' <= c && c <= '9') {
        return c.charCodeAt(0) - '0'.charCodeAt(0);
      } else if ('A' <= c && c <= 'Z') {
        return c.charCodeAt(0) - 'A'.charCodeAt(0) + 10;
      } else {
        switch (c) {
        case ' ' : return 36;
        case '$' : return 37;
        case '%' : return 38;
        case '*' : return 39;
        case '+' : return 40;
        case '-' : return 41;
        case '.' : return 42;
        case '/' : return 43;
        case ':' : return 44;
        default :
          throw 'illegal char :' + c;
        }
      }
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // qr8BitByte
  //---------------------------------------------------------------------

  var qr8BitByte = function(data) {

    var _mode = QRMode.MODE_8BIT_BYTE;
    var _data = data;
    var _bytes = qrcode.stringToBytes(data);

    var _this = {};

    _this.getMode = function() {
      return _mode;
    };

    _this.getLength = function(buffer) {
      return _bytes.length;
    };

    _this.write = function(buffer) {
      for (var i = 0; i < _bytes.length; i += 1) {
        buffer.put(_bytes[i], 8);
      }
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // qrKanji
  //---------------------------------------------------------------------

  var qrKanji = function(data) {

    var _mode = QRMode.MODE_KANJI;
    var _data = data;

    var stringToBytes = qrcode.stringToBytesFuncs['SJIS'];
    if (!stringToBytes) {
      throw 'sjis not supported.';
    }
    !function(c, code) {
      // self test for sjis support.
      var test = stringToBytes(c);
      if (test.length != 2 || ( (test[0] << 8) | test[1]) != code) {
        throw 'sjis not supported.';
      }
    }('\u53cb', 0x9746);

    var _bytes = stringToBytes(data);

    var _this = {};

    _this.getMode = function() {
      return _mode;
    };

    _this.getLength = function(buffer) {
      return ~~(_bytes.length / 2);
    };

    _this.write = function(buffer) {

      var data = _bytes;

      var i = 0;

      while (i + 1 < data.length) {

        var c = ( (0xff & data[i]) << 8) | (0xff & data[i + 1]);

        if (0x8140 <= c && c <= 0x9FFC) {
          c -= 0x8140;
        } else if (0xE040 <= c && c <= 0xEBBF) {
          c -= 0xC140;
        } else {
          throw 'illegal char at ' + (i + 1) + '/' + c;
        }

        c = ( (c >>> 8) & 0xff) * 0xC0 + (c & 0xff);

        buffer.put(c, 13);

        i += 2;
      }

      if (i < data.length) {
        throw 'illegal char at ' + (i + 1);
      }
    };

    return _this;
  };

  //=====================================================================
  // GIF Support etc.
  //

  //---------------------------------------------------------------------
  // byteArrayOutputStream
  //---------------------------------------------------------------------

  var byteArrayOutputStream = function() {

    var _bytes = [];

    var _this = {};

    _this.writeByte = function(b) {
      _bytes.push(b & 0xff);
    };

    _this.writeShort = function(i) {
      _this.writeByte(i);
      _this.writeByte(i >>> 8);
    };

    _this.writeBytes = function(b, off, len) {
      off = off || 0;
      len = len || b.length;
      for (var i = 0; i < len; i += 1) {
        _this.writeByte(b[i + off]);
      }
    };

    _this.writeString = function(s) {
      for (var i = 0; i < s.length; i += 1) {
        _this.writeByte(s.charCodeAt(i) );
      }
    };

    _this.toByteArray = function() {
      return _bytes;
    };

    _this.toString = function() {
      var s = '';
      s += '[';
      for (var i = 0; i < _bytes.length; i += 1) {
        if (i > 0) {
          s += ',';
        }
        s += _bytes[i];
      }
      s += ']';
      return s;
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // base64EncodeOutputStream
  //---------------------------------------------------------------------

  var base64EncodeOutputStream = function() {

    var _buffer = 0;
    var _buflen = 0;
    var _length = 0;
    var _base64 = '';

    var _this = {};

    var writeEncoded = function(b) {
      _base64 += String.fromCharCode(encode(b & 0x3f) );
    };

    var encode = function(n) {
      if (n < 0) {
        // error.
      } else if (n < 26) {
        return 0x41 + n;
      } else if (n < 52) {
        return 0x61 + (n - 26);
      } else if (n < 62) {
        return 0x30 + (n - 52);
      } else if (n == 62) {
        return 0x2b;
      } else if (n == 63) {
        return 0x2f;
      }
      throw 'n:' + n;
    };

    _this.writeByte = function(n) {

      _buffer = (_buffer << 8) | (n & 0xff);
      _buflen += 8;
      _length += 1;

      while (_buflen >= 6) {
        writeEncoded(_buffer >>> (_buflen - 6) );
        _buflen -= 6;
      }
    };

    _this.flush = function() {

      if (_buflen > 0) {
        writeEncoded(_buffer << (6 - _buflen) );
        _buffer = 0;
        _buflen = 0;
      }

      if (_length % 3 != 0) {
        // padding
        var padlen = 3 - _length % 3;
        for (var i = 0; i < padlen; i += 1) {
          _base64 += '=';
        }
      }
    };

    _this.toString = function() {
      return _base64;
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // base64DecodeInputStream
  //---------------------------------------------------------------------

  var base64DecodeInputStream = function(str) {

    var _str = str;
    var _pos = 0;
    var _buffer = 0;
    var _buflen = 0;

    var _this = {};

    _this.read = function() {

      while (_buflen < 8) {

        if (_pos >= _str.length) {
          if (_buflen == 0) {
            return -1;
          }
          throw 'unexpected end of file./' + _buflen;
        }

        var c = _str.charAt(_pos);
        _pos += 1;

        if (c == '=') {
          _buflen = 0;
          return -1;
        } else if (c.match(/^\s$/) ) {
          // ignore if whitespace.
          continue;
        }

        _buffer = (_buffer << 6) | decode(c.charCodeAt(0) );
        _buflen += 6;
      }

      var n = (_buffer >>> (_buflen - 8) ) & 0xff;
      _buflen -= 8;
      return n;
    };

    var decode = function(c) {
      if (0x41 <= c && c <= 0x5a) {
        return c - 0x41;
      } else if (0x61 <= c && c <= 0x7a) {
        return c - 0x61 + 26;
      } else if (0x30 <= c && c <= 0x39) {
        return c - 0x30 + 52;
      } else if (c == 0x2b) {
        return 62;
      } else if (c == 0x2f) {
        return 63;
      } else {
        throw 'c:' + c;
      }
    };

    return _this;
  };

  //---------------------------------------------------------------------
  // gifImage (B/W)
  //---------------------------------------------------------------------

  var gifImage = function(width, height) {

    var _width = width;
    var _height = height;
    var _data = new Array(width * height);

    var _this = {};

    _this.setPixel = function(x, y, pixel) {
      _data[y * _width + x] = pixel;
    };

    _this.write = function(out) {

      //---------------------------------
      // GIF Signature

      out.writeString('GIF87a');

      //---------------------------------
      // Screen Descriptor

      out.writeShort(_width);
      out.writeShort(_height);

      out.writeByte(0x80); // 2bit
      out.writeByte(0);
      out.writeByte(0);

      //---------------------------------
      // Global Color Map

      // black
      out.writeByte(0x00);
      out.writeByte(0x00);
      out.writeByte(0x00);

      // white
      out.writeByte(0xff);
      out.writeByte(0xff);
      out.writeByte(0xff);

      //---------------------------------
      // Image Descriptor

      out.writeString(',');
      out.writeShort(0);
      out.writeShort(0);
      out.writeShort(_width);
      out.writeShort(_height);
      out.writeByte(0);

      //---------------------------------
      // Local Color Map

      //---------------------------------
      // Raster Data

      var lzwMinCodeSize = 2;
      var raster = getLZWRaster(lzwMinCodeSize);

      out.writeByte(lzwMinCodeSize);

      var offset = 0;

      while (raster.length - offset > 255) {
        out.writeByte(255);
        out.writeBytes(raster, offset, 255);
        offset += 255;
      }

      out.writeByte(raster.length - offset);
      out.writeBytes(raster, offset, raster.length - offset);
      out.writeByte(0x00);

      //---------------------------------
      // GIF Terminator
      out.writeString(';');
    };

    var bitOutputStream = function(out) {

      var _out = out;
      var _bitLength = 0;
      var _bitBuffer = 0;

      var _this = {};

      _this.write = function(data, length) {

        if ( (data >>> length) != 0) {
          throw 'length over';
        }

        while (_bitLength + length >= 8) {
          _out.writeByte(0xff & ( (data << _bitLength) | _bitBuffer) );
          length -= (8 - _bitLength);
          data >>>= (8 - _bitLength);
          _bitBuffer = 0;
          _bitLength = 0;
        }

        _bitBuffer = (data << _bitLength) | _bitBuffer;
        _bitLength = _bitLength + length;
      };

      _this.flush = function() {
        if (_bitLength > 0) {
          _out.writeByte(_bitBuffer);
        }
      };

      return _this;
    };

    var getLZWRaster = function(lzwMinCodeSize) {

      var clearCode = 1 << lzwMinCodeSize;
      var endCode = (1 << lzwMinCodeSize) + 1;
      var bitLength = lzwMinCodeSize + 1;

      // Setup LZWTable
      var table = lzwTable();

      for (var i = 0; i < clearCode; i += 1) {
        table.add(String.fromCharCode(i) );
      }
      table.add(String.fromCharCode(clearCode) );
      table.add(String.fromCharCode(endCode) );

      var byteOut = byteArrayOutputStream();
      var bitOut = bitOutputStream(byteOut);

      // clear code
      bitOut.write(clearCode, bitLength);

      var dataIndex = 0;

      var s = String.fromCharCode(_data[dataIndex]);
      dataIndex += 1;

      while (dataIndex < _data.length) {

        var c = String.fromCharCode(_data[dataIndex]);
        dataIndex += 1;

        if (table.contains(s + c) ) {

          s = s + c;

        } else {

          bitOut.write(table.indexOf(s), bitLength);

          if (table.size() < 0xfff) {

            if (table.size() == (1 << bitLength) ) {
              bitLength += 1;
            }

            table.add(s + c);
          }

          s = c;
        }
      }

      bitOut.write(table.indexOf(s), bitLength);

      // end code
      bitOut.write(endCode, bitLength);

      bitOut.flush();

      return byteOut.toByteArray();
    };

    var lzwTable = function() {

      var _map = {};
      var _size = 0;

      var _this = {};

      _this.add = function(key) {
        if (_this.contains(key) ) {
          throw 'dup key:' + key;
        }
        _map[key] = _size;
        _size += 1;
      };

      _this.size = function() {
        return _size;
      };

      _this.indexOf = function(key) {
        return _map[key];
      };

      _this.contains = function(key) {
        return typeof _map[key] != 'undefined';
      };

      return _this;
    };

    return _this;
  };

  var createDataURL = function(width, height, getPixel) {
    var gif = gifImage(width, height);
    for (var y = 0; y < height; y += 1) {
      for (var x = 0; x < width; x += 1) {
        gif.setPixel(x, y, getPixel(x, y) );
      }
    }

    var b = byteArrayOutputStream();
    gif.write(b);

    var base64 = base64EncodeOutputStream();
    var bytes = b.toByteArray();
    for (var i = 0; i < bytes.length; i += 1) {
      base64.writeByte(bytes[i]);
    }
    base64.flush();

    return 'data:image/gif;base64,' + base64;
  };

  //---------------------------------------------------------------------
  // returns qrcode function.

  return qrcode;
}();

// multibyte support
!function() {

  qrcode.stringToBytesFuncs['UTF-8'] = function(s) {
    // http://stackoverflow.com/questions/18729405/how-to-convert-utf8-string-to-byte-array
    function toUTF8Array(str) {
      var utf8 = [];
      for (var i=0; i < str.length; i++) {
        var charcode = str.charCodeAt(i);
        if (charcode < 0x80) utf8.push(charcode);
        else if (charcode < 0x800) {
          utf8.push(0xc0 | (charcode >> 6),
              0x80 | (charcode & 0x3f));
        }
        else if (charcode < 0xd800 || charcode >= 0xe000) {
          utf8.push(0xe0 | (charcode >> 12),
              0x80 | ((charcode>>6) & 0x3f),
              0x80 | (charcode & 0x3f));
        }
        // surrogate pair
        else {
          i++;
          // UTF-16 encodes 0x10000-0x10FFFF by
          // subtracting 0x10000 and splitting the
          // 20 bits of 0x0-0xFFFFF into two halves
          charcode = 0x10000 + (((charcode & 0x3ff)<<10)
            | (str.charCodeAt(i) & 0x3ff));
          utf8.push(0xf0 | (charcode >>18),
              0x80 | ((charcode>>12) & 0x3f),
              0x80 | ((charcode>>6) & 0x3f),
              0x80 | (charcode & 0x3f));
        }
      }
      return utf8;
    }
    return toUTF8Array(s);
  };

}();

(function (factory) {
  if (typeof define === 'function' && define.amd) {
      define([], factory);
  } else if (typeof exports === 'object') {
      module.exports = factory();
  }
}(function () {
    return qrcode;
}));

return module.exports;
})();
