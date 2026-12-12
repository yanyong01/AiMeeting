import type { BriefingFile } from '../shared/types';

export function briefingContentForFile(activeFile: Pick<BriefingFile, 'content'> | undefined, meetingBriefing?: string): string | undefined {
  if (activeFile) return activeFile.content.trim() || undefined;
  return meetingBriefing?.trim() || undefined;
}
