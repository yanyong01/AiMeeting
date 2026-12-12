import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AppState, Attachment, Command, DesktopBridge } from '../shared/types';
const bridge: DesktopBridge = {
  getState: () => ipcRenderer.invoke('rt:state'),
  command: (command: Command) => ipcRenderer.invoke('rt:command', command),
  listModels: (baseUrl, apiKey, modelId) => ipcRenderer.invoke('rt:list-models', baseUrl, apiKey, modelId),
  generateRolePrompt: input => ipcRenderer.invoke('rt:generate-role-prompt', input),
  generateSkillPrompt: input => ipcRenderer.invoke('rt:generate-skill-prompt', input),
  optimizeMeetingGoal: input => ipcRenderer.invoke('rt:optimize-meeting-goal', input),
  cancelMeetingGoalOptimization: () => ipcRenderer.invoke('rt:cancel-meeting-goal-optimization'),
  onState: listener => { const handler = (_event: Electron.IpcRendererEvent, state: AppState) => listener(state); ipcRenderer.on('rt:state-changed', handler); return () => { ipcRenderer.removeListener('rt:state-changed', handler); }; },
  pickFiles: () => ipcRenderer.invoke('rt:pick-files'),
  readDroppedFiles: (files: File[]): Promise<Attachment[]> => ipcRenderer.invoke('rt:read-files', files.map(file => webUtils.getPathForFile(file))),
  readPastedFiles: async (files: File[]): Promise<Attachment[]> => ipcRenderer.invoke('rt:read-pasted-files', await Promise.all(files.map(async file => {
    const type = file.type.toLowerCase();
    const imageExtension = type.startsWith('image/') ? `.${type.slice(6).replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '')}` : '';
    return { name: file.name || (imageExtension ? `粘贴图片${imageExtension}` : '粘贴附件'), data: new Uint8Array(await file.arrayBuffer()) };
  }))),
  importSkill: () => ipcRenderer.invoke('rt:import-skill'),
  exportMeeting: (id, format) => ipcRenderer.invoke('rt:export-meeting', id, format),
  attachmentFile: (id, attachmentId, action) => ipcRenderer.invoke('rt:attachment-file', id, attachmentId, action),
  exportSkill: id => ipcRenderer.invoke('rt:export-skill', id),
  openExternal: url => ipcRenderer.invoke('rt:open-external', url),
};
contextBridge.exposeInMainWorld('roundtable', bridge);
