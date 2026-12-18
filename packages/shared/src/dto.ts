import type { Role } from './permissions';

export type Priority = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

export type UserDTO = { id: string; email: string; name: string; avatarColor: string };
export type WorkspaceDTO = { id: string; name: string; role: Role; createdAt: string };
export type MemberDTO = {
  userId: string;
  name: string;
  email: string;
  avatarColor: string;
  role: Role;
  joinedAt: string;
};
export type InvitationDTO = {
  id: string;
  email: string;
  role: Role;
  expiresAt: string;
  invitedBy: { id: string; name: string };
  createdAt: string;
};
export type BoardSummaryDTO = { id: string; projectId: string; name: string };
export type ProjectDTO = {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  boards: BoardSummaryDTO[];
  createdAt: string;
};
export type LabelDTO = { id: string; workspaceId: string; name: string; color: string };
export type ColumnDTO = {
  id: string;
  boardId: string;
  name: string;
  position: string;
  version: number;
};
export type TaskDTO = {
  id: string;
  workspaceId: string;
  boardId: string;
  columnId: string;
  title: string;
  description: string;
  position: string;
  priority: Priority;
  dueDate: string | null;
  assigneeId: string | null;
  creatorId: string;
  version: number;
  labelIds: string[];
  commentCount: number;
  createdAt: string;
  updatedAt: string;
};
export type BoardDTO = {
  id: string;
  projectId: string;
  workspaceId: string;
  name: string;
  seq: number;
  columns: ColumnDTO[];
  tasks: TaskDTO[];
  labels: LabelDTO[];
  members: MemberDTO[];
};
export type CommentDTO = {
  id: string;
  taskId: string;
  body: string;
  createdAt: string;
  author: { id: string; name: string; avatarColor: string };
};
export type ActivityMeta = Record<string, string | string[] | boolean | null>;
export type ActivityItemDTO = {
  id: string;
  type: string;
  entityType: string;
  entityId: string;
  taskId: string | null;
  boardId: string | null;
  undoOfId: string | null;
  actor: { id: string; name: string; avatarColor: string };
  meta: ActivityMeta;
  createdAt: string;
};
export type SearchResultDTO = {
  taskId: string;
  boardId: string;
  boardName: string;
  workspaceId: string;
  title: string;
  snippet: string;
  rank: number;
};
export type InvitationPreviewDTO = {
  workspaceName: string;
  role: Role;
  invitedBy: string;
  email: string;
};

export type MutationMeta = { eventId: string; boardSeq: number | null };
export type DataResponse<T> = { data: T };
export type MutationResponse<T> = { data: T; meta: MutationMeta };
export type PageResponse<T> = { data: T[]; nextCursor: string | null };
