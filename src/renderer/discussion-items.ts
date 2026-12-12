import { discussionItemNumbers } from '../shared/discussion-numbering';
import type { ConsensusVote, DiscussionItem, Meeting, Message } from '../shared/types';

export interface DiscussionProgress {
  items: DiscussionItem[];
  completed: number;
  current: number;
  currentLabel?: string;
  total: number;
  percent: number;
}

export function discussionVoteLabel(vote: Pick<ConsensusVote, 'agree' | 'abstained'>): string {
  return vote.agree ? '同意（有效票）' : vote.abstained ? '弃权（不计入）' : '不同意见';
}

export function discussionVoteText(vote: ConsensusVote, roleName: string): string {
  const label = `${discussionVoteLabel(vote)} · ${roleName}`;
  return vote.agree ? label : `${label}：${vote.reason.trim() || (vote.abstained ? '未提供弃权原因' : '未提供不同意原因')}`;
}

export interface ConvergenceBudgetText {
  summary: string;
  detail: string;
}

export function convergenceBudgetText(meeting: Pick<Meeting, 'discussionItems' | 'roleSnapshots' | 'turn' | 'maxTurns'>): ConvergenceBudgetText | undefined {
  const item = meeting.discussionItems?.find(value => value.status === 'active');
  const budget = item?.convergence;
  if (!item || !budget) return;
  if (item.kind === 'synthesis' && item.deliveryReview) return {
    summary: '最终收口 · 当前修订第 ' + (item.revision ?? 1) + ' 版',
    detail: '未通过将由相关角色修改后重新表决，不跳过；整场正式发言：' + meeting.turn + '/' + meeting.maxTurns + '。文档与结论共同通过后才完成交付。'
  };
  const online = meeting.roleSnapshots.filter(role => role.connection === 'online').length;
  return {
    summary: `当前事项补充预算：${budget.supplementalBatches}/2 批 · ${budget.supplementalTurns}/${online} 人次 · 共识检查 ${budget.failedRounds}/3 次`,
    detail: `整场正式发言：${meeting.turn}/${meeting.maxTurns}。单事项补充最多两批、合计不超过在线角色数；到限后停止自由讨论：最多一次定向处理，或记录缺口、责任方和重开条件；为最终审核预留预算。`
  };
}

export function discussionSystemMessage(message: Message, roleName?: string): string {
  // 旧会议只精简已知的逐角色同意记录，保留原始数据及其他系统消息。
  const prefix = (message.content.startsWith('【体验模式模拟确认】') ? '【体验模式模拟确认】' : '') + roleName;
  if (message.kind === 'system' && message.roleId && roleName && message.content.startsWith(prefix + '明确同意候选结论：')) return prefix + '：同意';
  return message.content.replace(/当前事项第\s*(\d+)\s*轮未通过：/g, '当前事项第 $1 次共识检查未通过：');
}

export function discussionProgress(meeting: Pick<Meeting, 'discussionItems'>): DiscussionProgress {
  // 发起人决策保留在已决事项与纪要中，不能补成议程或计入讨论进度。
  const items = (meeting.discussionItems ?? []).map(item => ({ ...item }));
  // 否决和待确认均为已处理结果，计入推进进度，但不代表事项已通过。
  const main = items.filter(item => !item.remedy);
  const runningRemedies = new Set(items.filter(item => item.remedy && (item.status === 'active' || item.status === 'pending')).map(item => item.remedy!.parentId));
  const completed = main.filter(item => !runningRemedies.has(item.id) && (item.status === 'completed' || item.status === 'rejected' || item.status === 'unresolved')).length;
  const total = main.length;
  // 子事项使用父项编号加子序号，不改变主事项总数和后续序号。
  const active = items.find(item => item.status === 'active') ?? items.find(item => item.status === 'incomplete');
  const label = active ? discussionItemNumbers(items).get(active.id) : undefined;
  const current = label ? Number(label.split('.')[0]) || 0 : completed === total ? total : 0;
  return { items, completed, current, ...(active?.remedy && label ? { currentLabel: label } : {}), total, percent: total ? Math.round(completed / total * 100) : 0 };
}
