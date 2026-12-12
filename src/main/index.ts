import { app, BrowserWindow, ipcMain, dialog, safeStorage, shell, Menu, type IpcMainInvokeEvent } from 'electron';
import { join, resolve } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Store, type BundledConfig } from './store';
import { AppService } from './service';
import { readAttachments, readAttachmentData, parseSkillFile, exportSkillFiles } from './materials';
import type { Command, Meeting } from '../shared/types';
import { AttachmentFiles } from './attachment-files';
import { withMeetingParticipants } from '../shared/meeting-participants';

app.setName('圆桌 AI');
if (process.env.ROUNDTABLE_DEBUG_PORT && !app.isPackaged) {
  app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
  app.commandLine.appendSwitch('remote-debugging-port', process.env.ROUNDTABLE_DEBUG_PORT);
}
let window: BrowserWindow | null = null;
let service: AppService | null = null;
let store: Store | null = null;
const devUrl = !app.isPackaged ? process.env.ROUNDTABLE_DEV_URL : undefined;
const rendererFile = join(__dirname, '../renderer/index.html');
const titleBarColors = {
  light: { color: '#f7f9f7', symbolColor: '#253b32' },
  'deep-space': { color: '#0c1120', symbolColor: '#e4e9f5' },
  forest: { color: '#102c25', symbolColor: '#d8f1e1' },
  ocean: { color: '#10283a', symbolColor: '#d8ecfa' },
  sunset: { color: '#38231f', symbolColor: '#ffe5d6' },
  lavender: { color: '#29243a', symbolColor: '#eee6ff' },
};
function assertSender(event: IpcMainInvokeEvent) {
  if (!window || event.sender.id !== window.webContents.id || event.senderFrame !== window.webContents.mainFrame) throw new Error('无法验证请求来源');
  const url = event.senderFrame.url;
  if (devUrl ? !url.startsWith(devUrl + '/') && url !== devUrl : url !== pathToFileURL(rendererFile).toString()) throw new Error('请求来源不受信任');
}
function handle(channel: string, handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => { assertSender(event); return handler(event, ...args); });
}
function markdown(meeting: Meeting) {
  const status = meeting.status === 'completed' ? '已结束' : '尚未结束';
  const names = new Map(meeting.roleSnapshots.map(role => [role.id, `${role.name} · ${role.title}`]));
  return `# ${meeting.title}\n\n${status} · ${new Date(meeting.createdAt).toLocaleString('zh-CN')} · ${meeting.mode === 'demo' ? '体验模式' : '真实模型'}\n\n## 讨论目标\n\n${meeting.goal}\n\n## 会议全局提示词\n\n${meeting.globalPrompt || '未设置'}\n\n## 发起人解析\n\n${meeting.briefing || '未生成'}\n\n## 会议材料\n\n${meeting.attachments.map(file => `- ${file.name}`).join('\n') || '无'}\n\n## 会议纪要\n\n${withMeetingParticipants(meeting, meeting.summary || '尚未生成最终纪要')}\n\n## 发起人决策\n\n${meeting.decisions.map((decision, index) => `${index + 1}. ${decision}`).join('\n') || '暂无'}\n\n## 参与情况\n\n${meeting.roleSnapshots.map(role => `- ${role.name}（${role.title}）：${role.connection === 'offline' ? `掉线，${role.error || '未知原因'}` : '在线'}`).join('\n')}\n\n## 完整记录\n\n${meeting.messages.map(message => `### ${message.kind === 'host' ? '发起人（用户）' : message.kind === 'moderator' ? '发起人（AI 主持人）' : message.kind === 'system' ? '系统' : message.kind === 'summary' ? '会议纪要' : names.get(message.roleId || '') || '角色'} · ${new Date(message.createdAt).toLocaleTimeString('zh-CN')}\n\n${message.content}${message.interrupted ? '\n\n> 此条发言被打断。' : ''}${message.failed ? message.kind === 'moderator' ? '\n\n> 此条主持发言生成失败。' : '\n\n> 此条发言因掉线中断。' : ''}`).join('\n\n')}`;
}
async function readBundledConfig(): Promise<BundledConfig | undefined> {
  if (!app.isPackaged) return undefined;
  try {
    return JSON.parse(await readFile(join(__dirname, '../seed/bundled-config.json'), 'utf8')) as BundledConfig;
  } catch {
    return undefined;
  }
}
async function bootstrap() {
  const devDataDir = !app.isPackaged && process.env.ROUNDTABLE_DATA_DIR;
  const dataDir = devDataDir ? resolve(devDataDir) : app.getPath('userData');
  const modelEnvPath = process.env.ROUNDTABLE_ENV_PATH
    ? resolve(process.env.ROUNDTABLE_ENV_PATH)
    : join(app.isPackaged || devDataDir ? dataDir : app.getAppPath(), '.env');
  await mkdir(dataDir, { recursive: true });
  const bundledConfig = await readBundledConfig();
  store = new Store(join(dataDir, 'roundtable.sqlite'), {
    encrypt: value => { if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法保存密钥'); return safeStorage.encryptString(value).toString('base64'); },
    decrypt: value => { if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用'); return safeStorage.decryptString(Buffer.from(value, 'base64')); },
  }, bundledConfig, modelEnvPath);
  service = new AppService(store);
  const tempPath = app.getPath('temp');
  const previewRoot = process.platform === 'win32' && /[^\x00-\x7f]/.test(tempPath)
    ? join(process.env.SystemRoot || tempPath, 'Temp', 'roundtable-ai')
    : join(tempPath, 'roundtable-ai');
  const attachmentFiles = new AttachmentFiles(join(dataDir, 'attachments'), previewRoot);
  const preserveAttachment = attachmentFiles.preserve.bind(attachmentFiles);
  let titleBarTheme = service.getState().settings.theme;
  window = new BrowserWindow({ titleBarStyle: 'hidden', titleBarOverlay: { ...titleBarColors[titleBarTheme], height: 36 }, width: 1440, height: 960, minWidth: 1000, minHeight: 700, title: '圆桌 AI', backgroundColor: titleBarColors[titleBarTheme].color, autoHideMenuBar: true, show: false, icon: join(__dirname, '../../resources/icon.ico'), webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false } });
  Menu.setApplicationMenu(null);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) service?.cancelMeetingGoalOptimization();
  });
  window.webContents.on('render-process-gone', () => service?.cancelMeetingGoalOptimization());
  window.webContents.on('will-navigate', (event, url) => { if (url !== (devUrl ? `${devUrl}/` : pathToFileURL(rendererFile).toString())) event.preventDefault(); });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [`default-src 'self'; script-src 'self'${devUrl ? " 'unsafe-inline'" : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'${devUrl ? ' ws://127.0.0.1:5173 http://127.0.0.1:5173' : ''}; object-src 'none'; frame-src 'none'; base-uri 'self'`] } }));
  handle('rt:state', () => service!.getState());
  handle('rt:command', (_event, command: Command) => service!.command(command));
  handle('rt:list-models', (_event, baseUrl: string, apiKey: string, modelId?: string) => service!.listModels(baseUrl, apiKey, modelId));
  handle('rt:generate-role-prompt', (_event, input) => service!.generateRolePrompt(input));
  handle('rt:generate-skill-prompt', (_event, input) => service!.generateSkillPrompt(input));
  handle('rt:optimize-meeting-goal', (_event, input) => service!.optimizeMeetingGoal(input));
  handle('rt:cancel-meeting-goal-optimization', () => service!.cancelMeetingGoalOptimization());
  handle('rt:pick-files', async () => {
    const result = await dialog.showOpenDialog(window!, { title: '添加讨论材料', properties: ['openFile', 'multiSelections'], filters: [{ name: '常见讨论材料', extensions: ['txt','md','markdown','pdf','doc','docx','xls','xlsx','csv','ppt','pptx','json','jsonl','xml','yaml','yml','toml','ini','log','ts','tsx','js','jsx','mjs','cjs','py','java','go','rs','rb','php','swift','kt','kts','c','cpp','h','hpp','cs','sh','bash','ps1','bat','cmd','html','xhtml','css','scss','less','vue','svelte','sql','tex','ipynb','png','jpg','jpeg','gif','webp','bmp','svg','ico','tif','tiff','avif','heic','heif','zip','rar','7z','tar','gz','bz2','xz','mp3','wav','m4a','flac','mp4','mov','avi','mkv','webm'] }, { name: '所有文件', extensions: ['*'] }] });
    return result.canceled ? [] : readAttachments(result.filePaths, preserveAttachment);
  });
  handle('rt:read-files', (_event, paths: string[]) => {
    if (!Array.isArray(paths) || paths.length > 10 || paths.some(path => typeof path !== 'string' || path.length > 4096)) throw new Error('文件列表无效');
    return readAttachments(paths, preserveAttachment);
  });
  handle('rt:read-pasted-files', (_event, files: Array<{ name: string; data: Uint8Array }>) => readAttachmentData(files, preserveAttachment));
  handle('rt:import-skill', async () => {
    const result = await dialog.showOpenDialog(window!, { title: '导入 SKILL.md 或技能 JSON', properties: ['openFile'], filters: [{ name: '技能文件', extensions: ['md','json'] }] });
    if (result.canceled) return null;
    const skill = await parseSkillFile(result.filePaths[0]);
    await service!.command({ type: 'skill.save', skill });
    return skill;
  });
  handle('rt:export-meeting', async (_event, id: string, format: 'md' | 'json') => {
    if (format !== 'md' && format !== 'json') throw new Error('导出格式无效');
    const meeting = service!.getState().meetings.find(item => item.id === id);
    if (!meeting) throw new Error('会议不存在');
    const name = meeting.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80);
    const result = await dialog.showSaveDialog(window!, { title: '导出会议记录', defaultPath: `${name}.${format}`, filters: [{ name: format === 'md' ? 'Markdown' : 'JSON', extensions: [format] }] });
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, format === 'md' ? markdown(meeting) : JSON.stringify(meeting, null, 2), 'utf8');
    return true;
  });
  handle('rt:attachment-file', async (_event, id: string, attachmentId: string, action: 'open' | 'download') => {
    if (typeof id !== 'string' || typeof attachmentId !== 'string' || !['open', 'download'].includes(action)) throw new Error('附件操作无效');
    const meeting = service!.getState().meetings.find(meeting => meeting.id === id);
    if (!meeting) throw new Error('会议不存在');
    if (action === 'open') {
      const error = await shell.openPath(await attachmentFiles.preview(meeting, attachmentId));
      if (error) throw new Error('无法打开附件，请下载后使用相应软件打开');
      return true;
    }
    const file = await attachmentFiles.content(meeting, attachmentId);
    const result = await dialog.showSaveDialog(window!, { title: '下载会议附件', defaultPath: file.name });
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, file.data); return true;
  });
  handle('rt:export-skill', async (_event, id: string) => {
    const skill = service!.getState().skills.find(item => item.id === id);
    if (!skill) throw new Error('技能不存在');
    const result = await dialog.showOpenDialog(window!, { title: '选择技能导出位置（会创建独立文件夹）', properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled) return false;
    const folder = `${skill.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 60)}-${Date.now()}`;
    await exportSkillFiles(skill, join(result.filePaths[0], folder));
    return true;
  });
  handle('rt:open-external', (_event, url: string) => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') throw new Error('仅允许打开 GitHub 技能来源页面');
    return shell.openExternal(parsed.toString());
  });
  service.subscribe(state => {
    if (!window || window.isDestroyed()) return;
    if (state.settings.theme !== titleBarTheme) {
      titleBarTheme = state.settings.theme;
      window.setTitleBarOverlay(titleBarColors[titleBarTheme]);
      window.setBackgroundColor(titleBarColors[titleBarTheme].color);
    }
    window.webContents.send('rt:state-changed', state);
  });
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => { service?.cancelMeetingGoalOptimization(); window = null; });
  if (devUrl) await window.loadURL(devUrl); else await window.loadFile(rendererFile);
}
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.whenReady().then(bootstrap).catch(error => { dialog.showErrorBox('圆桌 AI 启动失败', error instanceof Error ? error.message : '未知启动错误'); app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { service?.dispose(); store?.close(); });
}
