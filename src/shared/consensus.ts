export const DEFAULT_CONSENSUS_THRESHOLD = 2 / 3;
export const CONSENSUS_THRESHOLDS = [DEFAULT_CONSENSUS_THRESHOLD, 0.75, 1];

export function consensusThresholdLabel(value: number): string {
  return value === DEFAULT_CONSENSUS_THRESHOLD ? '2/3' : `${Math.round(value * 10_000) / 100}%`;
}

// 旧设置和旧会议快照可能仍保存 50%；生效时统一提升到最低 2/3。
export function effectiveConsensusThreshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CONSENSUS_THRESHOLD;
  return Math.min(1, Math.max(DEFAULT_CONSENSUS_THRESHOLD, value));
}

export function validateConsensusThreshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < DEFAULT_CONSENSUS_THRESHOLD || value > 1) throw new Error('事项通过比例不能低于 2/3 且不超过 100%');
  return value;
}
