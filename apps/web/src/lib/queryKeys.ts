export const qk = {
  me: ['me'] as const,
  workspaces: ['workspaces'] as const,
  workspace: (id: string) => ['workspace', id] as const,
  members: (id: string) => ['workspace', id, 'members'] as const,
  invitations: (id: string) => ['workspace', id, 'invitations'] as const,
  projects: (id: string) => ['workspace', id, 'projects'] as const,
  labels: (id: string) => ['workspace', id, 'labels'] as const,
  activity: (id: string, boardId?: string) =>
    ['workspace', id, 'activity', boardId ?? 'all'] as const,
  board: (id: string) => ['board', id] as const,
  comments: (taskId: string) => ['task', taskId, 'comments'] as const,
  taskActivity: (taskId: string) => ['task', taskId, 'activity'] as const,
  search: (q: string) => ['search', q] as const,
};
