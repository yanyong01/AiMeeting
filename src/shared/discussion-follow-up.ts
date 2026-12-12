import type { DiscussionItem, Meeting, RoleSnapshot } from './types';

export const DISCUSSION_EVIDENCE_PREFIX = '复议补充：';

export function canRecordDiscussionEvidence(meetingStatus: Meeting['status'], item: DiscussionItem): boolean {
  return item.followUp?.kind !== 'remedies' && (meetingStatus === 'paused' || meetingStatus === 'completed') &&
    (item.kind === 'synthesis' ? item.status === 'incomplete' : item.status === 'unresolved');
}

export function blocksDelivery(item: DiscussionItem): boolean {
  if (item.status === 'completed') return false;
  if (item.kind === 'synthesis') return true;
  if (item.status === 'rejected') return item.deliveryRequirement === 'required';
  return item.deliveryRequirement !== 'optional' || item.status !== 'unresolved';
}

export function excludedFromDelivery(item: DiscussionItem): boolean {
  return item.kind !== 'synthesis' && (item.status === 'unresolved' || item.status === 'rejected') && !blocksDelivery(item);
}

export function followUpDetails(item: DiscussionItem, roles: Pick<RoleSnapshot, 'id' | 'name'>[]): string[] {
  const followUp = item.followUp;
  const reason = followUp?.reason || item.rejectionReason || item.convergence?.blocker || '尚未形成通过结论';
  const owner = followUp?.ownerRoleId && roles.find(role => role.id === followUp.ownerRoleId)?.name;
  return [
    `当前候选：${item.result || '尚无候选'}`,
    `关键异议或原因：${reason}`,
    `下一步：${followUp?.nextStep || (item.status === 'rejected' ? '保留正式否决，不重复表决旧候选' : '补充可核对的信息或提交实质修订')}`,
    `责任方或重开条件：${owner ? owner + '；' : ''}${followUp?.reopenWhen || '出现新证据、新授权或实质修订后再评估'}`,
    blocksDelivery(item) ? '阻塞交付' : item.status === 'rejected' ? '不通过，不作为已确认成果' : '不阻塞交付；最终审核须明确排除，不代表通过',
  ];
}
