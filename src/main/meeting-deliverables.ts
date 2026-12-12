import { randomUUID } from 'node:crypto';
import { DISCUSSION_EVIDENCE_PREFIX, excludedFromDelivery, followUpDetails } from '../shared/discussion-follow-up';
import { discussionItemNumbers } from '../shared/discussion-numbering';
import type { ConsensusVote, DiscussionItem, GeneratedAttachment, Meeting, Message } from '../shared/types';

export const SYNTHESIS_TITLE = '总结与成果交付：汇总以上所有事项，核对原始会议目标';

function agendaTitleKey(title: string): string {
  // 只去掉展示序号，不使用相似度删除技术事项，也保留版本号和比较符号。
  return title.trim().replace(/^(?:第\s*[0-9一二三四五六七八九十百]+\s*项[：:、.．\s]*|[0-9]+[、)）]\s*|[0-9]+[.．](?![0-9])\s*)/, '').replace(/\s+/g, '').replace(/：/g, ':').toLocaleLowerCase();
}

function isSynthesis(item: DiscussionItem): boolean {
  if (item.remedy) return false;
  if (item.kind === 'synthesis') return true;
  const title = agendaTitleKey(item.title).replace(/[：:，,、。；;]/g, '');
  return /^(?:最终|会议)?总结(?:与|及|和)成果交付(?:汇总(?:以上|前述)?(?:全部|所有)事项(?:并)?核对原始会议目标)?$/.test(title) ||
    /^(?:汇总|总结)(?:以上|前述)?(?:全部|所有)(?:讨论)?事项(?:并)?(?:核对|对照)(?:原始|最初)会议(?:目标|目的)$/.test(title);
}

export function preserveDiscussionRecord(target: DiscussionItem, item: DiscussionItem): void {
  const { mergedItems, ...record } = item;
  if (record.result || record.voting || record.status !== 'pending') (target.mergedItems ??= []).push(structuredClone(record));
  if (mergedItems?.length) (target.mergedItems ??= []).push(...mergedItems);
}

export function ensureSynthesisItem(meeting: Pick<Meeting, 'discussionItems'>): void {
  const items = meeting.discussionItems ??= [];
  const summaries = items.filter(isSynthesis);
  const hadActiveSummary = summaries.some(item => item.status === 'active');
  const final: DiscussionItem = items.find(item => item.kind === 'synthesis') ??
    { id: randomUUID(), title: SYNTHESIS_TITLE, kind: 'synthesis', status: 'pending', source: 'host' };
  for (const item of summaries) if (item !== final) preserveDiscussionRecord(final, item);
  final.title = SYNTHESIS_TITLE;
  const ordinary: DiscussionItem[] = [];
  const parents = new Set(items.flatMap(item => item.remedy ? [item.remedy.parentId] : []));
  const byTitle = new Map<string, { item: DiscussionItem; index: number }>();
  for (const item of items) {
    if (isSynthesis(item)) continue;
    if (item.remedy || item.followUp?.kind === 'remedies' || parents.has(item.id)) { ordinary.push(item); continue; }
    const key = agendaTitleKey(item.title);
    const entry = byTitle.get(key);
    const previous = entry?.item;
    // 发起人手工议程及正在修订的已完成主题保持原身份，只消除明确的模型重复。
    if (item.source === 'host' || !previous || previous.status !== item.status && previous.status !== 'pending' && item.status !== 'pending') {
      ordinary.push(item);
      if (item.source !== 'host') byTitle.set(key, { item, index: ordinary.length - 1 });
      continue;
    }
    if (previous.status === 'pending' && item.status !== 'pending') {
      preserveDiscussionRecord(item, previous);
      ordinary[entry!.index] = item;
      byTitle.set(key, { item, index: entry!.index });
    } else preserveDiscussionRecord(previous, item);
  }
  const unfinished = ordinary.some(item => item.status !== 'completed' && item.status !== 'rejected' && item.status !== 'unresolved');
  // 重开总结时保存历史表决；历史成果仍引用原事项ID，不改写附件归属。
  if (unfinished && (final.status === 'completed' || final.status === 'rejected' || final.status === 'unresolved')) {
    const { mergedItems: _history, ...record } = final;
    preserveDiscussionRecord(final, record);
    final.status = 'pending'; delete final.result; delete final.voting; delete final.rejectionReason; delete final.candidateArtifacts; delete final.followUp; final.convergence = undefined; final.revision = (final.revision ?? 1) + 1;
  }
  if (unfinished && final.status === 'active') final.status = 'pending';
  if (!unfinished && hadActiveSummary && final.status === 'pending') final.status = 'active';
  if (!ordinary.some(item => item.status === 'active') && ordinary.some(item => item.status === 'pending')) ordinary.find(item => item.status === 'pending')!.status = 'active';
  meeting.discussionItems = [...ordinary, final];
}

function ballotMessageMatches(message: Message | undefined, vote: ConsensusVote): message is Message {
  const suffix = vote.abstained ? '：弃权（不计入有效票），原因：' + vote.reason : vote.agree ? '：同意' : '：不同意，原因：' + vote.reason;
  return message?.content.endsWith(suffix) ?? false;
}

// 旧档案没有结果消息的事项 ID 时，只使用唯一、逐字匹配且有同事项票据印证的表决记录。
function approvedRecordRefs(items: DiscussionItem[], messages: Message[]) {
  const byId = new Map(items.map(item => [item.id, item]));
  const byConclusion = new Map<string, DiscussionItem | null>();
  for (const item of items) if (item.result) byConclusion.set(item.result, byConclusion.has(item.result) ? null : item);
  const refs = new Map<string, { result: Message; candidate?: Message; votes: Map<string, Message> } | null>();
  let candidate: { message: Message; conclusion: string; votes: Map<string, Message> } | undefined;
  for (const message of messages) {
    if (message.kind !== 'system' || message.failed || message.interrupted || message.streaming) continue;
    if (message.roleId) {
      if (candidate && message.discussionItemId && byId.has(message.discussionItemId)) {
        candidate.votes.set(`${message.discussionItemId}:${message.roleId}`, message);
      }
      continue;
    }
    const proposed = /^候选结论（逐一收集意见，[^\n]+?）：([\s\S]+)$/.exec(message.content);
    if (proposed) { candidate = { message, conclusion: proposed[1], votes: new Map() }; continue; }
    const approved = /^(?:当前事项已获所有参与角色明确同意|所有参与角色明确同意的最终结论|当前事项已按比例通过（[^\n]+?）)：([\s\S]+)$/.exec(message.content);
    if (!approved) continue;
    const item = message.discussionItemId ? byId.get(message.discussionItemId) : byConclusion.get(approved[1]);
    if (item?.status === 'completed' && item.result === approved[1] && item.voting?.passed && item.voting.discussionItemId === item.id) {
      const matched = candidate && candidate.conclusion === approved[1] && (!candidate.message.discussionItemId || candidate.message.discussionItemId === item.id) ? candidate : undefined;
      const votes = matched?.votes ?? new Map<string, Message>();
      if (message.discussionItemId || matched && item.voting.votes.some(vote => ballotMessageMatches(votes.get(`${item.id}:${vote.roleId}`), vote))) {
        refs.set(item.id, refs.has(item.id) ? null : { result: message, candidate: matched?.message, votes });
      }
    }
    candidate = undefined;
  }
  return refs;
}

function approvedBallot(item: DiscussionItem, roles: ReadonlyMap<string, string>, refs: ReturnType<typeof approvedRecordRefs>, budget: number): string {
  const voting = item.voting;
  if (!voting?.passed || voting.discussionItemId !== item.id) return '未记录可关联的正式通过票据。';
  const ref = refs.get(item.id);
  const valid = voting.votes.filter(vote => !vote.abstained);
  const locator = (message: Message) => `消息ID=${message.id}，时间戳=${message.createdAt}`;
  const header = `正式票据（事项ID：${item.id}）：${valid.filter(vote => vote.agree).length}/${valid.length} 票同意，弃权 ${voting.votes.length - valid.length} 票，通过门槛 ${voting.threshold * 100}%。\n获票结论记录：${ref ? locator(ref.result) : '无可核对的消息引用；以本事项保存的结论及正式票据为准'}。${ref?.candidate ? '\n候选正文记录：' + locator(ref.candidate) : ''}`;
  const rows: string[] = [];
  let remaining = budget - header.length;
  for (const vote of voting.votes) {
    const outcome = vote.abstained ? '弃权' : vote.agree ? '同意' : '不同意';
    const message = ref?.votes.get(`${item.id}:${vote.roleId}`);
    const row = `- ${roles.get(vote.roleId) ?? vote.roleId} (roleId=${vote.roleId})：${outcome}${vote.reason ? '；原因：' + vote.reason.slice(0, 500) + (vote.reason.length > 500 ? '…' : '') : ''}${ballotMessageMatches(message, vote) ? '；' + locator(message) : ''}`;
    if (row.length > remaining) break;
    rows.push(row); remaining -= row.length + 1;
  }
  return [header, ...rows, ...(rows.length < voting.votes.length ? ['其余逐人票据因上下文限额省略，以事项档案为准。'] : [])].join('\n');
}

export function synthesisContext(meeting: Pick<Meeting, 'goal' | 'discussionItems' | 'decisions'> & Partial<Pick<Meeting, 'roleSnapshots' | 'messages'>>): string {
  // 补法只从已完成的父项纳入成果，部分通过不构成父项结论。
  const agenda = meeting.discussionItems ?? [];
  const numbers = discussionItemNumbers(agenda);
  const items = agenda.filter(item => item.kind !== 'synthesis' && !item.remedy);
  const parents = new Set(items.filter(item => item.status === 'completed').map(item => item.id));
  const remedies = new Map<string, DiscussionItem[]>();
  for (const item of agenda) if (item.status === 'completed' && item.remedy && parents.has(item.remedy.parentId)) {
    const children = remedies.get(item.remedy.parentId) ?? [];
    children.push(item); remedies.set(item.remedy.parentId, children);
  }
  const children = [...remedies.values()].flat();
  const approved = [...items.filter(item => item.status === 'completed'), ...children];
  const refs = approvedRecordRefs(agenda, meeting.messages ?? []);
  const roles = new Map((meeting.roleSnapshots ?? []).map(role => [role.id, role.name]));
  const ballotBudget = Math.max(500, Math.floor(64_000 / Math.max(1, approved.length)));
  const perItem = Math.max(200, Math.floor(120_000 / Math.max(1, items.length)));
  const records = items.map(item => {
    const outcome = item.status === 'rejected'
      ? `被否决的候选结论（非已确认）：${(item.result || '无').slice(0, perItem)}`
      : item.status === 'completed'
        ? `已通过结论：${(item.result || '未记录结论').slice(0, perItem)}`
        : `待确认原因：${item.convergence?.blocker || '尚未形成已通过结论'}；尚未形成已通过结论${item.result ? `；待确认内容：${item.result.slice(0, perItem)}` : ''}`;
    const dissent = item.status !== 'completed' && (!item.voting?.discussionItemId || item.voting.discussionItemId === item.id)
      ? item.voting?.votes.filter(vote => !vote.agree && !vote.abstained).map(vote => vote.reason).join('；').slice(0, 2_000) : '';
    const merged = remedies.get(item.id);
    const ballot = merged?.length
      ? '\n父项为已通过补法的合并结论，以下是各子事项的独立票据，不是父项重新表决：\n' + merged.map(child => `${numbers.get(child.id)}. ${child.title}（事项ID：${child.id}）\n${approvedBallot(child, roles, refs, ballotBudget)}`).join('\n')
      : item.status === 'completed' ? '\n' + approvedBallot(item, roles, refs, ballotBudget) : '';
    const followUp = item.status === 'completed' ? '' : '\n' + followUpDetails(item, meeting.roleSnapshots ?? []).slice(1).join('；').slice(0, 2_000);
    const exclusion = excludedFromDelivery(item) ? '\n明确排除于本次交付，不代表通过；若仍是必交依赖，不应批准最终交付。' : '';
    return `${numbers.get(item.id)}. [${item.status}] ${item.title}（事项ID：${item.id}）\n${outcome}${ballot}${item.status === 'rejected' ? `\n否决原因：${item.rejectionReason || '未记录否决原因'}` : ''}${dissent ? `\n不同意见：${dissent}` : ''}${followUp}${exclusion}`;
  }).join('\n\n');
  // 保存的发起人材料绑定最终事项，不能被另一事项较新的插话覆盖。
  const final = meeting.discussionItems?.find(item => item.kind === 'synthesis');
  const inputs: string[] = [];
  if (final) for (let i = (meeting.messages?.length ?? 0) - 1; i >= 0 && inputs.length < 4; i--) {
    const message = meeting.messages![i];
    if (message.kind === 'host' && message.discussionItemId === final.id && message.content.startsWith(DISCUSSION_EVIDENCE_PREFIX)) {
      inputs.push(`材料记录（消息ID=${message.id}，时间戳=${message.createdAt}）：${message.content.slice(DISCUSSION_EVIDENCE_PREFIX.length, DISCUSSION_EVIDENCE_PREFIX.length + 4_000)}`);
    }
  }
  const reviewInput = inputs.length ? `\n发起人补充的最终交付复议材料（需核对，不代表通过）：\n${inputs.reverse().join('\n')}` : '';
  const itemConclusions = new Set(agenda.map(item => item.result));
  return `原始会议目的（交付依据）：${meeting.goal}${reviewInput}\n全部前序事项与结论（未通过内容不得包装为已确认）：\n${records}\n其他已确认决策：\n${(meeting.decisions ?? []).filter(decision => !itemConclusions.has(decision)).join('\n').slice(0, 40_000)}`;
}

export function parseDeliverables(value: unknown, discussionItemId: string): GeneratedAttachment[] {
  if (!Array.isArray(value) || !value.length || value.length > 8) throw new Error('成果附件应为1至8份文件');
  const names = new Set<string>(); let total = 0;
  return value.map(entry => {
    if (!entry || typeof entry !== 'object') throw new Error('成果附件格式无效');
    const { name, content } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || name !== name.trim() || name.length > 150 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name) || !/\.(md|txt|csv|json)$/i.test(name)) throw new Error('成果附件名称或格式无效，仅支持md、txt、csv、json');
    const key = name.toLocaleLowerCase();
    if (names.has(key)) throw new Error('成果附件名称不能重复'); names.add(key);
    if (typeof content !== 'string' || !content.trim() || content.length > 60_000 || content.includes('\0')) throw new Error('成果附件正文为空或过大');
    total += content.length;
    if (total > 180_000) throw new Error('成果附件总量过大');
    if (name.toLowerCase().endsWith('.json')) { try { JSON.parse(content); } catch { throw new Error('成果附件JSON格式无效'); } }
    return { id: randomUUID(), name, kind: name.split('.').at(-1)!.toLowerCase(), text: content, size: Buffer.byteLength(content), createdAt: Date.now(), discussionItemId };
  });
}
