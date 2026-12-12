import type { DiscussionItem } from './types';

export function discussionItemNumbers(items: DiscussionItem[]): Map<string, string> {
  const main = new Map<string, number>();
  for (const item of items) if (!item.remedy) main.set(item.id, main.size + 1);
  return new Map(items.map(item => [item.id, item.remedy
    ? `${main.get(item.remedy.parentId) ?? '?'}.${item.remedy.sequence}` : String(main.get(item.id))]));
}
