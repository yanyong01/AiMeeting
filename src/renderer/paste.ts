import type { Attachment, DesktopBridge } from '../shared/types';

export const PASTE_BRIDGE_RESTART_MESSAGE = '当前窗口仍在使用旧版附件桥接，请重启圆桌 AI 后重试';

export async function readPastedAttachments(
  bridge: Partial<Pick<DesktopBridge, 'readPastedFiles'>> | undefined,
  files: File[],
  notify: (message: string) => void,
): Promise<Attachment[]> {
  // Vite can refresh the renderer while an older Electron preload remains alive.
  if (typeof bridge?.readPastedFiles !== 'function') {
    notify(PASTE_BRIDGE_RESTART_MESSAGE);
    return [];
  }
  try {
    return await bridge.readPastedFiles(files);
  } catch (reason) {
    notify(reason instanceof Error ? reason.message : '无法读取粘贴附件');
    return [];
  }
}
