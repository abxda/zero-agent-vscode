// Agent Client Protocol (ACP) types as spoken by `zero acp`.
// Mirrors zero/internal/acp/types.go.

export interface ContentBlock {
  type: 'text' | 'image' | 'audio' | 'resource' | 'resource_link';
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: unknown;
}

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities: {
    loadSession: boolean;
    promptCapabilities: { image: boolean; audio: boolean; embeddedContext: boolean };
  };
  agentInfo?: { name: string; version?: string };
  authMethods: unknown[];
}

export interface SessionConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface SessionConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: string;
  currentValue: string;
  options: SessionConfigOptionValue[];
}

export interface SessionMode {
  id: string;
  name: string;
  description?: string;
}

export interface SessionModeState {
  currentModeId: string;
  availableModes: SessionMode[];
}

export interface NewSessionResult {
  sessionId: string;
  configOptions?: SessionConfigOption[];
  modes?: SessionModeState;
}

export interface LoadSessionResult {
  configOptions?: SessionConfigOption[];
  modes?: SessionModeState;
}

export type StopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'cancelled';

export interface PromptResult {
  stopReason: StopReason;
}

export type ToolKind =
  | 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';
export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface ToolCallContent {
  type: 'content' | 'diff' | 'terminal';
  content?: ContentBlock;
  path?: string;
  oldText?: string;
  newText?: string;
}

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export interface ToolCallUpdate {
  sessionUpdate?: 'tool_call' | 'tool_call_update';
  toolCallId: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  rawInput?: Record<string, unknown>;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
}

export interface ContentChunk {
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk';
  content: ContentBlock;
}

export interface PlanEntry {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}

export interface PlanUpdate {
  sessionUpdate: 'plan';
  entries: PlanEntry[];
}

export interface CurrentModeUpdate {
  sessionUpdate: 'current_mode_update';
  currentModeId: string;
}

export interface AvailableCommandsUpdate {
  sessionUpdate: 'available_commands_update';
  availableCommands: { name: string; description: string }[];
}

export type SessionUpdate =
  | ContentChunk
  | ToolCallUpdate
  | PlanUpdate
  | CurrentModeUpdate
  | AvailableCommandsUpdate;

export interface SessionNotification {
  sessionId: string;
  update: SessionUpdate;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface RequestPermissionParams {
  sessionId: string;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
}

export interface RequestPermissionResult {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };
}
