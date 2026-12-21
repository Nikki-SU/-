/**
 * 学习系统 · 本地磁盘存储层（零依赖 ES module）
 *
 * 主方案：File System Access API
 *   - 用户选一个本地目录作为「学习数据目录」
 *   - <课程名>.md                原始课程 Markdown
 *   - <课程名>.progress.json    该课程的进度 state
 *   - 目录 handle 结构化克隆进 IndexedDB，刷新后取回并恢复 readwrite 权限
 *
 * 降级方案：localStorage（浏览器不支持磁盘 API / IndexedDB 出错时）
 *   - 用 key 前缀区分课程，仍然支持多课程共存
 *   - 首次降级会把旧的单课程 localStorage 数据迁移为一门课程
 *
 * 对外 API 在两种模式下完全一致，调用方不需要分支判断。
 */

const DB_NAME = 'xuexi-fs';
const DB_VERSION = 1;
const STORE_NAME = 'meta';
const HANDLE_KEY = 'dirHandle';
const LAST_COURSE_KEY = 'lastCourse';

const LS_COURSES = 'xuexi-system-courses';
const LS_MD_PREFIX = 'xuexi-system-course-md:';
const LS_STATE_PREFIX = 'xuexi-system-state-v1:';
const LS_LAST_COURSE = 'xuexi-system-last-course';
// 全局设置（AI Key / 接口 / 模型）不属于任何课程，单独存 localStorage 固定 key，
// 与存储模式无关；切换课程、刷新页面、从浏览器存储切到磁盘目录都不会丢。
const LS_GLOBAL_SETTINGS = 'xuexi-system-global-settings';
const LEGACY_MD = 'xuexi-system-course-md';
const LEGACY_STATE = 'xuexi-system-state-v1';

let mode = 'local';          // 'fs' | 'local'
let dirHandle = null;
let warning = null;
const writeChains = new Map(); // 同一文件的写入串行化，避免并发 createWritable 互相覆盖

/* ---------------- 基础工具 ---------------- */

export function isFsSupported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export function getMode() {
  return mode;
}

export function getWarning() {
  return warning;
}

export function sanitizeCourseKey(raw) {
  let s = String(raw == null ? '' : raw)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') // Windows / POSIX 非法文件名字符
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')                         // 避免隐藏文件 / 相对路径
    .slice(0, 80);
  return s || '未命名课程';
}

export function mdName(key) {
  return `${key}.md`;
}

export function progressName(key) {
  return `${key}.progress.json`;
}

function lsGet(k) {
  try { return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null; }
  catch { return null; }
}
function lsSet(k, v) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(k, v);
    return true;
  } catch { return false; }
}
function lsDel(k) {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(k); } catch { /* 忽略 */ }
}

/* ---------------- 全局设置（与课程无关，始终存浏览器本地） ---------------- */

/** 读取全局设置；无存档或格式异常时返回 null。 */
export function readGlobalSettings() {
  const raw = lsGet(LS_GLOBAL_SETTINGS);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}

/** 写入全局设置。只保留已知字段，绝不写进课程 md / 进度文件。 */
export function writeGlobalSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const clean = {};
  const VALID = ['single', 'multi', 'fill', 'short', 'essay', 'term'];
  for (const k of ['apiKey', 'apiBase', 'model', 'provider']) {
    if (k in settings) clean[k] = settings[k];
  }
  if ('enabledTypes' in settings) {
    const arr = Array.isArray(settings.enabledTypes)
      ? VALID.filter((k) => settings.enabledTypes.includes(k)) : [];
    clean.enabledTypes = arr.length ? arr : [...VALID];
  }
  if ('debtTypes' in settings) {
    clean.debtTypes = Array.isArray(settings.debtTypes)
      ? [...new Set(VALID.filter((k) => settings.debtTypes.includes(k)))] : [];
  }
  // 朗读设置：开关 / 自动朗读 / 倍速（限制在 0.5~5.0）
  if ('readEnabled' in settings) clean.readEnabled = !!settings.readEnabled;
  if ('readAuto' in settings) clean.readAuto = !!settings.readAuto;
  if ('readRate' in settings) {
    const r = Number(settings.readRate);
    clean.readRate = Number.isFinite(r) ? Math.min(5, Math.max(0.5, r)) : 1;
  }
  return lsSet(LS_GLOBAL_SETTINGS, JSON.stringify(clean));
}

function lsCourses() {
  try {
    const raw = lsGet(LS_COURSES);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

function lsAddCourse(key) {
  const list = lsCourses();
  if (!list.includes(key)) lsSet(LS_COURSES, JSON.stringify([...list, key]));
}

function lsRemoveCourse(key) {
  lsSet(LS_COURSES, JSON.stringify(lsCourses().filter((x) => x !== key)));
}

/* ---------------- IndexedDB（持久化目录 handle） ---------------- */

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    req.onblocked = () => reject(new Error('IndexedDB 被其它标签页占用'));
  });
}

async function idbGet(key) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const r = tx.objectStore(STORE_NAME).get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error || new Error('读取 IndexedDB 失败'));
    });
  } finally {
    try { db.close(); } catch { /* 忽略 */ }
  }
}

async function idbSet(key, value) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('写入 IndexedDB 失败'));
      tx.onabort = () => reject(tx.error || new Error('写入 IndexedDB 被中止'));
    });
  } finally {
    try { db.close(); } catch { /* 忽略 */ }
  }
}

/* ---------------- 权限 ---------------- */

async function ensurePermission(handle, readwrite) {
  const opts = { mode: readwrite ? 'readwrite' : 'read' };
  if (typeof handle.queryPermission !== 'function') return true; // 老实现视为已授权
  let perm = await handle.queryPermission(opts);
  if (perm === 'granted') return true;
  if (perm === 'prompt' && typeof handle.requestPermission === 'function') {
    try { perm = await handle.requestPermission(opts); }
    catch { return false; }
  }
  return perm === 'granted';
}

/* ---------------- 串行写入（File System Access API） ---------------- */

async function waitPending(name) {
  const p = writeChains.get(name);
  if (p) { try { await p; } catch { /* 忽略 */ } }
}

function writeTextFile(name, text) {
  const prev = writeChains.get(name) || Promise.resolve();
  const task = prev.catch(() => {}).then(async () => {
    const fh = await dirHandle.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    try {
      await writable.write(String(text));
    } finally {
      await writable.close();
    }
  });
  writeChains.set(name, task);
  task.catch(() => {}).then(() => {
    if (writeChains.get(name) === task) writeChains.delete(name);
  });
  return task;
}

/* ---------------- 初始化 / 目录选择 ---------------- */

function migrateLegacy() {
  // 只在还没建立多课程索引时迁移，避免反复迁移
  if (lsCourses().length) return;
  const md = lsGet(LEGACY_MD);
  if (!md) return;
  let key = '我的课程';
  const m = String(md).match(/^#\s+(.+)$/m);
  if (m) key = m[1].replace(/\*\*/g, '').trim();
  key = sanitizeCourseKey(key);
  lsSet(LS_MD_PREFIX + key, md);
  const oldState = lsGet(LEGACY_STATE);
  if (oldState) lsSet(LS_STATE_PREFIX + key, oldState);
  lsAddCourse(key);
  lsDel(LEGACY_MD);
  lsDel(LEGACY_STATE);
}

/**
 * 启动时调用：优先尝试从 IndexedDB 恢复目录 handle；失败则降级 localStorage。
 * 返回 { mode, needSetup, warning }
 *   needSetup = true 表示浏览器支持磁盘 API 但还没有可用目录，需要引导用户选择。
 */
export async function init() {
  dirHandle = null;
  warning = null;

  if (!isFsSupported()) {
    mode = 'local';
    warning = '当前浏览器不支持磁盘存储（File System Access API），数据保存在浏览器中，清除浏览器数据或隐私模式下会丢失。';
    migrateLegacy();
    return { mode, needSetup: false, warning };
  }

  try {
    const handle = await idbGet(HANDLE_KEY);
    if (handle && await ensurePermission(handle, true)) {
      dirHandle = handle;
      mode = 'fs';
    } else {
      mode = 'local';
      warning = handle
        ? '学习数据目录的读写权限未授予，已临时降级为浏览器存储；请重新选择目录。'
        : null;
    }
  } catch (e) {
    mode = 'local';
    warning = `读取学习数据目录失败，已降级为浏览器存储：${e && e.message ? e.message : e}`;
  }

  if (mode === 'local') migrateLegacy();
  return { mode, needSetup: mode !== 'fs', warning };
}

/** 弹出系统目录选择器，保存 handle 到 IndexedDB。用户取消时抛 AbortError。 */
export async function pickDirectory() {
  if (!isFsSupported()) throw new Error('当前浏览器不支持磁盘存储');
  const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
  if (!await ensurePermission(handle, true)) throw new Error('未获得目录读写权限');
  dirHandle = handle;
  mode = 'fs';
  warning = null;
  await idbSet(HANDLE_KEY, handle);

  // 降级模式下已有的课程搬到新目录，避免旧数据在切换存储后消失
  for (const key of lsCourses()) {
    const md = lsGet(LS_MD_PREFIX + key);
    const stateText = lsGet(LS_STATE_PREFIX + key);
    if (md) await writeTextFile(mdName(key), md);
    if (stateText) await writeTextFile(progressName(key), stateText);
    lsDel(LS_MD_PREFIX + key);
    lsDel(LS_STATE_PREFIX + key);
  }
  lsSet(LS_COURSES, '[]');
  const last = lsGet(LS_LAST_COURSE);
  if (last) { await idbSet(LAST_COURSE_KEY, last); lsDel(LS_LAST_COURSE); }
  return handle;
}

/** 是否已有一个可用的磁盘目录 */
export function hasDirectory() {
  return mode === 'fs' && !!dirHandle;
}

/* ---------------- 课程读写（两种模式 API 一致） ---------------- */

export async function listCourses() {
  if (mode === 'fs' && dirHandle) {
    const out = [];
    for await (const [name, handle] of dirHandle.entries()) {
      if (handle && handle.kind === 'file' && name.endsWith('.md')) {
        out.push(name.slice(0, -3));
      }
    }
    return out.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }
  return lsCourses().sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

export async function readCourse(key) {
  if (mode === 'fs' && dirHandle) {
    const fh = await dirHandle.getFileHandle(mdName(key));
    return await (await fh.getFile()).text();
  }
  return lsGet(LS_MD_PREFIX + key) || '';
}

export async function writeCourse(key, md) {
  if (mode === 'fs' && dirHandle) {
    await writeTextFile(mdName(key), md);
  } else {
    if (!lsSet(LS_MD_PREFIX + key, String(md))) throw new Error('浏览器存储空间不足，无法保存课程');
    lsAddCourse(key);
  }
}

export async function readProgress(key) {
  let raw = null;
  if (mode === 'fs' && dirHandle) {
    try {
      const fh = await dirHandle.getFileHandle(progressName(key));
      raw = await (await fh.getFile()).text();
    } catch { return null; } // 文件不存在 = 新课程
  } else {
    raw = lsGet(LS_STATE_PREFIX + key);
  }
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

/** 写进度。内部吞掉异常并返回布尔值，调用方（engine.saveState）可同步 fire-and-forget。 */
export async function writeProgress(key, state) {
  try {
    const text = JSON.stringify(state);
    if (mode === 'fs' && dirHandle) {
      await writeTextFile(progressName(key), text);
    } else {
      if (!lsSet(LS_STATE_PREFIX + key, text)) throw new Error('浏览器存储空间不足');
      lsAddCourse(key);
    }
    return true;
  } catch (e) {
    console.warn('[fsstore] 保存进度失败', e);
    warning = `最近一次进度保存失败：${e && e.message ? e.message : e}`;
    return false;
  }
}

export async function clearProgress(key) {
  if (mode === 'fs' && dirHandle) {
    await waitPending(progressName(key));
    try { await dirHandle.removeEntry(progressName(key)); } catch { /* 不存在 */ }
  } else {
    lsDel(LS_STATE_PREFIX + key);
  }
}

export async function deleteCourse(key) {
  if (mode === 'fs' && dirHandle) {
    await waitPending(mdName(key));
    await waitPending(progressName(key));
    try { await dirHandle.removeEntry(mdName(key)); } catch { /* 不存在 */ }
    try { await dirHandle.removeEntry(progressName(key)); } catch { /* 不存在 */ }
  } else {
    lsDel(LS_MD_PREFIX + key);
    lsDel(LS_STATE_PREFIX + key);
    lsRemoveCourse(key);
  }
  if (await getLastCourse() === key) await setLastCourse('');
}

export async function getLastCourse() {
  if (mode === 'fs') {
    try { return (await idbGet(LAST_COURSE_KEY)) || ''; }
    catch { return ''; }
  }
  return lsGet(LS_LAST_COURSE) || '';
}

export async function setLastCourse(key) {
  if (mode === 'fs') {
    try { await idbSet(LAST_COURSE_KEY, key || ''); } catch { /* 忽略 */ }
  } else {
    lsSet(LS_LAST_COURSE, key || '');
  }
}
