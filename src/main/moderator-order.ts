import type { RoleSnapshot } from '../shared/types';

const ORDER_TAG = '<speaker_order>';

// 调度信息留在主进程，分块到达的标签前缀也不能显示到讨论正文。
export function moderatorText(raw: string): string {
  const start = raw.indexOf(ORDER_TAG);
  if (start >= 0) return raw.slice(0, start).trimEnd();
  for (let length = ORDER_TAG.length - 1; length > 0; length--) {
    if (raw.endsWith(ORDER_TAG.slice(0, length))) return raw.slice(0, -length);
  }
  return raw;
}

export function moderatorOrder(raw: string, roles: RoleSnapshot[]): string[] {
  const aliases = new Map<string, Set<string>>();
  for (const role of roles) for (const label of [role.name, role.title]) {
    const key = label.trim().toLowerCase();
    if (key) aliases.set(key, new Set([...(aliases.get(key) ?? []), role.id]));
  }
  const unique = new Map([...aliases].filter(([, ids]) => ids.size === 1).map(([label, ids]) => [label, [...ids][0]]));
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = [...unique.keys()].sort((a, b) => b.length - a.length).map(escape).join('|');
  const visible: { index: number; ids: string[] }[] = [];
  if (names) {
    const alias = `(?:${names})(?![a-zA-Z0-9_])`;
    const target = `${alias}(?:\\s*[（(]${alias}[）)])?`;
    const targets = `${target}(?:\\s*(?:、|，|,|和|与|及|→|->)\\s*${target})*`;
    const boundary = '(?:^|[。！？!?；;，,\\n：:])\\s*(?:(?:现在|接下来|本轮|本项|首先)\\s*[，,]?\\s*)?';
    const action = '(?:发言|提交|给出|提供|说明|介绍|补充|拆解|评审|核对|回应|确认|讨论|汇报|讲解|阐述|负责)';
    const sequence = '(?:先|再|随后|接着|然后|最后|依次|分别|按顺序|继续)';
    const patterns = [
      `${boundary}(?:请(?:先由|由)?|(?:先|再|随后|接着|然后|最后)(?:请|由)|由)\\s*(${targets})\\s*${sequence}?\\s*${action}`,
      `${boundary}(${targets})\\s*${sequence}\\s*${action}`,
    ];
    for (const pattern of patterns) for (const match of moderatorText(raw).matchAll(new RegExp(pattern, 'giu'))) {
      const ids = [...match[1].matchAll(new RegExp(alias, 'giu'))].map(value => unique.get(value[0].toLowerCase())!);
      visible.push({ index: match.index!, ids });
    }
  }
  // 旧服务可能只返回正文。仅识别明确点名指令，不把角色提及或同名职位当成调度。
  if (visible.length) return [...new Set(visible.sort((a, b) => a.index - b.index).flatMap(value => value.ids))];
  const control = /<speaker_order>([\s\S]*?)<\/speaker_order>/.exec(raw);
  if (!control) return [];
  try {
    const data: unknown = JSON.parse(control[1]);
    if (!data || typeof data !== 'object' || !('roleIds' in data) || !Array.isArray(data.roleIds)) return [];
    const known = new Set(roles.map(role => role.id));
    return [...new Set(data.roleIds.filter((id): id is string => typeof id === 'string' && known.has(id)))].slice(0, roles.length);
  } catch { return []; }
}
