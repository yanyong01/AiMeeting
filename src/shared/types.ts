export interface Attachment { id: string; name: string; size: number; kind: string; text: string; originalAvailable?: boolean }
export interface GeneratedAttachment extends Attachment { createdAt: number; discussionItemId: string }
export interface Role { id: string; industry?: string; name: string; title: string; description: string; avatar: string; color: string; prompt: string; learningBase?: string; skillIds: string[]; modelId: string }
export interface Skill { id: string; industry?: string; name: string; description: string; content: string; learningBase?: string; source?: string; version?: string; resources?: Record<string, string> }
export interface ModelConfig { id: string; name: string; baseUrl: string; model: string; hasKey: boolean }
export type Theme = 'light' | 'deep-space' | 'forest' | 'ocean' | 'sunset' | 'lavender';
export type FontFamily = 'system' | 'serif' | 'mono' | 'rounded';
export type FontSize = 13 | 14 | 16 | 18 | 20 | 22;
export interface Settings { defaultModelId: string; defaultMeetingGlobalPrompt: string; consensusThreshold: number; demoMode: boolean; maxConcurrentMeetings: number; theme: Theme; fontFamily: FontFamily; fontSize: FontSize }
export interface RoleSnapshot extends Role { connection: 'online' | 'offline'; error?: string; lastErrorAt?: number }
export interface Message { id: string; kind: 'speech' | 'host' | 'moderator' | 'system' | 'summary'; roleId?: string; content: string; thinking?: string; createdAt: number; streaming?: boolean; interrupted?: boolean; failed?: boolean; round?: number; discussionItemId?: string }
export interface HandRaise { roleId: string; reason: string; sequence: number }
export interface Clarification { id: string; roleId: string; question: string; context: string; options: string[]; businessDecision?: boolean }
export type DiscussionItemStatus = 'pending' | 'active' | 'completed' | 'rejected' | 'unresolved' | 'incomplete';
export interface BriefingTopic { id: string; title: string; detail?: string; generatedAt?: number }
export interface LayeredBriefing { l0: string; l1: string; topics: BriefingTopic[]; generatedAt: number }
export interface ConsensusVote { roleId: string; agree: boolean; abstained?: boolean; reason: string }
export interface DiscussionVoting { discussionItemId?: string; excludedItemIds?: string[]; threshold: number; votes: ConsensusVote[]; passed: boolean }
export interface DiscussionConvergence { focusedUsed?: boolean; proposerRoleId?: string; deliveryInputKey?: string; supplementalTurns: number; supplementalBatches: number; failedRounds: number; blocker?: string }
export type DeliveryRequirement = 'required' | 'optional';
export interface DiscussionFollowUp {
  kind: 'evidence' | 'authorization' | 'votes' | 'candidate' | 'revision' | 'stalled' | 'limit' | 'remedies';
  reason: string;
  nextStep: string;
  reopenWhen: string;
  ownerRoleId?: string;
  authorization?: Clarification;
  reconnectRoleIds?: string[];
  reconnected?: boolean;
  change?: string;
}
export interface DiscussionItem { remedy?: { parentId: string; sequence: number; messageId: string; quote: string; objections: string[] }; deliveryRequirement?: DeliveryRequirement; followUp?: DiscussionFollowUp; deliveryReview?: boolean; revision?: number; candidateArtifacts?: GeneratedAttachment[]; mergedItems?: DiscussionItem[]; convergence?: DiscussionConvergence; id: string; title: string; status: DiscussionItemStatus; result?: string; rejectionReason?: string; voting?: DiscussionVoting; source?: 'model' | 'host'; briefingTopicId?: string; kind?: 'synthesis' }
export type BriefingFileStatus = 'pending' | 'streaming' | 'completed' | 'failed' | 'cancelled';
export interface BriefingFile { attachmentId: string; name: string; status: BriefingFileStatus; content: string; error?: string }
export interface BriefingProgress { current: number; total: number; fileName: string }
export type MeetingStatus = 'running' | 'paused' | 'waiting' | 'concluding' | 'completed';
export type LearningKind = 'role' | 'skill';
export interface LearningEvidence { messageId: string; kind: 'host' | 'speech' | 'consensus'; roleId?: string; content: string }
export interface LearningCitation { messageId: string; quote: string }
export interface LearningTarget { kind: LearningKind; targetId: string; name: string; before: string; beforeHash: string }
export interface LearningLesson { kind: LearningKind; targetId: string; optimizedPrompt: string; reason: string; evidence: LearningCitation[] }
export interface LearningProposal extends LearningTarget { id: string; after: string; reason: string; evidence: LearningCitation[]; status: 'draft' | 'applied' | 'reverted'; appliedAt?: number; revertedAt?: number }
export interface LearningProposalUpdate { id: string; after: string }
export type LearningTaskStatus = 'pending' | 'generating' | 'ready' | 'failed' | 'cancelled';
export interface LearningTask { id: string; kind: LearningKind; targetId: string; name: string; status: LearningTaskStatus; modelId?: string; modelName?: string; evidence?: LearningEvidence[]; progress?: number; error?: string; timeoutPhase?: 'first-token' | 'idle' | 'overall' }
export interface MeetingLearning { id: string; status: 'generating' | 'partial' | 'ready' | 'failed' | 'cancelled' | 'skipped'; createdAt: number; version: number; proposals: LearningProposal[]; progress: number; total: number; tasks?: LearningTask[]; error?: string }
export interface Meeting { convergence?: DiscussionConvergence; learningRuns?: MeetingLearning[]; id: string; title: string; goal: string; globalPrompt?: string; consensusThreshold?: number; briefing?: string; layeredBriefing?: LayeredBriefing; briefingStatus?: BriefingFileStatus; briefingError?: string; briefingProgress?: BriefingProgress; briefingFiles?: BriefingFile[]; roleIds: string[]; roleSnapshots: RoleSnapshot[]; attachments: Attachment[]; generatedAttachments?: GeneratedAttachment[]; messages: Message[]; handQueue: HandRaise[]; clarification: Clarification | null; decisions: string[]; discussionItems?: DiscussionItem[]; summary: string; summaries: string[]; memory: string; status: MeetingStatus; statusReason?: string; mode: 'demo' | 'live'; turn: number; pointer: number; version: number; coveredRoleIds: string[]; maxTurns: number; turnIncrement?: number; limitMinutes: number; createdAt: number; updatedAt: number; startedAt: number; endedAt?: number; autoEndAt?: number; lastSpeakerId?: string }
export interface DistillMessage { id: string; role: 'user' | 'assistant'; content: string; streaming?: boolean }
export interface DistillSession { id: string; mode: 'colleague' | 'boss'; messages: DistillMessage[]; attachments: Attachment[]; working: boolean; error?: string; result?: { skill: Omit<Skill, 'id'>; role: Omit<Role, 'id'> }; source?: string; version?: string }
export interface RolePromptInput { name: string; title: string; description: string; industry?: string; skills: string[]; currentPrompt?: string; modelId?: string }
export interface MeetingGoalOptimizationInput { goal: string; mode: Meeting['mode'] }
export interface SkillPromptInput { name: string; description: string; industry?: string; currentPrompt?: string; modelId?: string }
export interface AppState { roles: Role[]; skills: Skill[]; models: ModelConfig[]; meetings: Meeting[]; settings: Settings; distillSessions: DistillSession[]; notice?: string }
export type Command =
 | { type: 'role.save'; role: Role }
 | { type: 'role.delete'; id: string }
 | { type: 'skill.save'; skill: Skill }
 | { type: 'skill.delete'; id: string }
 | { type: 'model.save'; model: ModelConfig; apiKey?: string }
 | { type: 'model.saveMany'; models: ModelConfig[]; apiKey?: string; keySourceId?: string }
 | { type: 'model.delete'; id: string }
 | { type: 'model.test'; id: string }
 | { type: 'settings.save'; settings: Settings }
 | { type: 'meeting.create'; title: string; goal: string; globalPrompt?: string; consensusThreshold?: number; roleIds: string[]; attachments: Attachment[]; maxTurns?: number; limitMinutes?: number; mode: 'demo' | 'live' }
 | { type: 'meeting.learning.generate'; id: string }
 | { type: 'meeting.learning.cancel'; id: string }
 | { type: 'meeting.learning.retry'; id: string; runId: string; taskId: string }
 | { type: 'meeting.learning.apply' | 'meeting.learning.revert'; id: string; runId: string; proposalIds: string[]; proposalUpdates?: LearningProposalUpdate[] }
 | { type: 'meeting.attachment.delete'; id: string; attachmentId: string }
 | { type: 'meeting.rename'; id: string; title: string }
 | { type: 'meeting.discussion.add'; id: string; title: string; deliveryRequirement?: DeliveryRequirement }
 | { type: 'meeting.discussion.update'; id: string; itemId: string; title: string; deliveryRequirement?: DeliveryRequirement }
 | { type: 'meeting.discussion.delivery'; id: string; itemId: string; deliveryRequirement: DeliveryRequirement }
 | { type: 'meeting.discussion.evidence'; id: string; itemId: string; change: string }
 | { type: 'meeting.discussion.delete'; id: string; itemId: string }
 | { type: 'meeting.discussion.deleteMany'; id: string; itemIds: string[] }
 | { type: 'meeting.discussion.calibrate'; id: string; itemId: string }
 | { type: 'meeting.interrupt'; id: string; content: string; attachments?: Attachment[] }
 | { type: 'meeting.briefing.start'; id: string; attachmentIds?: string[] }
 | { type: 'meeting.briefing.stop'; id: string }
 | { type: 'meeting.clarify'; id: string; answer: string }
 | { type: 'meeting.pause'; id: string }
 | { type: 'meeting.resume'; id: string }
  | { type: 'meeting.restart'; id: string }
 | { type: 'meeting.end'; id: string }
 | { type: 'meeting.continue'; id: string }
 | { type: 'meeting.cancelEnd'; id: string }
 | { type: 'meeting.reconnect'; id: string; roleId: string }
 | { type: 'meeting.delete'; id: string }
 | { type: 'distill.create'; mode: 'colleague' | 'boss' }
 | { type: 'distill.send'; id: string; content: string; attachments: Attachment[] }
 | { type: 'distill.save'; id: string; skill: Omit<Skill, 'id'>; role: Omit<Role, 'id'> }
 | { type: 'distill.delete'; id: string }
 | { type: 'distill.cancel'; id: string };
export interface DesktopBridge {
 getState(): Promise<AppState>;
 command(command: Command): Promise<AppState>;
 listModels(baseUrl: string, apiKey: string, modelId?: string): Promise<string[]>;
 generateRolePrompt(input: RolePromptInput): Promise<string>;
  generateSkillPrompt(input: SkillPromptInput): Promise<string>;
  optimizeMeetingGoal(input: MeetingGoalOptimizationInput): Promise<string>;
  cancelMeetingGoalOptimization(): Promise<void>;
 onState(listener: (state: AppState) => void): () => void;
 pickFiles(): Promise<Attachment[]>;
 readDroppedFiles(files: File[]): Promise<Attachment[]>;
  readPastedFiles(files: File[]): Promise<Attachment[]>;
 importSkill(): Promise<Skill | null>;
 exportMeeting(id: string, format: 'md' | 'json'): Promise<boolean>;
 attachmentFile(id: string, attachmentId: string, action: 'open' | 'download'): Promise<boolean>;
 exportSkill(id: string): Promise<boolean>;
 openExternal(url: string): Promise<void>;
}
declare global { interface Window { roundtable: DesktopBridge } }
