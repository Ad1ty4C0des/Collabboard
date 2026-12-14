import { keysAfter } from '@collabboard/shared';
import type { Priority, PrismaClient, Role } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { env } from '../env';

export type DemoUserKey = 'alice' | 'bob' | 'carol' | 'dave' | 'guest';

export type DemoSeed = {
  users: Record<DemoUserKey, string>;
  workspaceId: string;
  projectId: string;
  boardId: string;
  columns: Record<string, string>;
  tasks: Record<string, string>;
};

const USER_SPECS: ReadonlyArray<{
  key: DemoUserKey;
  email: string;
  name: string;
  avatarColor: string;
  role: Role;
}> = [
  {
    key: 'alice',
    email: 'alice@demo.dev',
    name: 'Alice Kumar',
    avatarColor: '#6366f1',
    role: 'OWNER',
  },
  { key: 'bob', email: 'bob@demo.dev', name: 'Bob Mehta', avatarColor: '#0ea5e9', role: 'ADMIN' },
  {
    key: 'carol',
    email: 'carol@demo.dev',
    name: 'Carol Das',
    avatarColor: '#10b981',
    role: 'MEMBER',
  },
  {
    key: 'dave',
    email: 'dave@demo.dev',
    name: 'Dave Iyer',
    avatarColor: '#f59e0b',
    role: 'VIEWER',
  },
  {
    key: 'guest',
    email: 'guest@collabboard.dev',
    name: 'Guest',
    avatarColor: '#64748b',
    role: 'VIEWER',
  },
];

const LABEL_SPECS = [
  { name: 'Bug', color: '#ef4444' },
  { name: 'Feature', color: '#3b82f6' },
  { name: 'Design', color: '#a855f7' },
  { name: 'Chore', color: '#64748b' },
] as const;

const COLUMN_NAMES = ['To Do', 'In Progress', 'Review', 'Done'] as const;

type TaskSpec = {
  column: (typeof COLUMN_NAMES)[number];
  title: string;
  description: string;
  priority: Priority;
  assignee: DemoUserKey | null;
  labels: string[];
  dueDays?: number;
};

const TASK_SPECS: ReadonlyArray<TaskSpec> = [
  {
    column: 'To Do',
    title: 'Fix login redirect',
    description: 'Preserve the ?next= query param after signing in from an invite link.',
    priority: 'HIGH',
    assignee: 'alice',
    labels: ['Bug'],
    dueDays: 2,
  },
  {
    column: 'To Do',
    title: 'Design empty workspace state',
    description: 'Show a clear create-workspace CTA when a new user signs up.',
    priority: 'MEDIUM',
    assignee: 'carol',
    labels: ['Design', 'Feature'],
    dueDays: 4,
  },
  {
    column: 'To Do',
    title: 'Add keyboard drag announcements',
    description: 'Announce column and row moves for screen readers using dnd-kit.',
    priority: 'LOW',
    assignee: 'bob',
    labels: ['Feature'],
  },
  {
    column: 'To Do',
    title: 'Document API error codes',
    description: 'Keep error codes synchronized between server and web client.',
    priority: 'NONE',
    assignee: null,
    labels: ['Chore'],
  },
  {
    column: 'To Do',
    title: 'Audit invitation expiry copy',
    description: 'Clarify error state when an invite link has expired or been revoked.',
    priority: 'LOW',
    assignee: 'carol',
    labels: ['Design'],
    dueDays: 7,
  },
  {
    column: 'In Progress',
    title: 'Build workspace switcher',
    description: 'Allow switching between workspaces from the sidebar header.',
    priority: 'HIGH',
    assignee: 'carol',
    labels: ['Feature'],
    dueDays: 1,
  },
  {
    column: 'In Progress',
    title: 'Wire optimistic card drag',
    description: 'Apply fractional key moves locally and roll back on error.',
    priority: 'URGENT',
    assignee: 'alice',
    labels: ['Feature'],
    dueDays: 1,
  },
  {
    column: 'In Progress',
    title: 'Fix avatar contrast in dark mode',
    description: 'Ensure initials stay readable against bright avatar colors.',
    priority: 'MEDIUM',
    assignee: 'bob',
    labels: ['Bug', 'Design'],
    dueDays: 3,
  },
  {
    column: 'In Progress',
    title: 'Add rate limit headers to auth',
    description: 'Limit repeated login and register attempts with Redis.',
    priority: 'MEDIUM',
    assignee: 'alice',
    labels: ['Feature'],
  },
  {
    column: 'Review',
    title: 'Implement refresh token rotation',
    description: 'Revoke the whole token family when a rotated token is reused.',
    priority: 'URGENT',
    assignee: 'alice',
    labels: ['Feature'],
    dueDays: 1,
  },
  {
    column: 'Review',
    title: 'Restrict viewer role mutations',
    description: 'Verify VIEWER receives 403 on write routes and UI hides controls.',
    priority: 'HIGH',
    assignee: 'bob',
    labels: ['Bug'],
    dueDays: 2,
  },
  {
    column: 'Review',
    title: 'Add cursor pagination helper',
    description: 'Paginate workspace activity by (createdAt, id) without OFFSET.',
    priority: 'LOW',
    assignee: 'carol',
    labels: ['Chore'],
  },
  {
    column: 'Done',
    title: 'Set up Docker Postgres and Redis',
    description: 'Configure dev compose services with healthchecks and test DBs.',
    priority: 'MEDIUM',
    assignee: 'alice',
    labels: ['Chore'],
  },
  {
    column: 'Done',
    title: 'Configure Tailwind v4 theme tokens',
    description: 'Initialize shadcn/ui with dark mode enabled by default.',
    priority: 'LOW',
    assignee: 'bob',
    labels: ['Design'],
  },
  {
    column: 'Done',
    title: 'Create fractional key generator',
    description: 'Generate base-62 lexicographic keys sorted under COLLATE C.',
    priority: 'HIGH',
    assignee: 'alice',
    labels: ['Feature'],
  },
];

export async function seedDemo(prisma: PrismaClient): Promise<DemoSeed> {
  const passwordHash = await bcrypt.hash('password123', env.BCRYPT_COST);

  return prisma.$transaction(async (tx) => {
    const userPairs: Array<[DemoUserKey, string]> = [];
    for (const spec of USER_SPECS) {
      const user = await tx.user.create({
        data: {
          email: spec.email,
          name: spec.name,
          passwordHash,
          avatarColor: spec.avatarColor,
        },
      });
      userPairs.push([spec.key, user.id]);
    }
    const users = Object.fromEntries(userPairs) as Record<DemoUserKey, string>;

    const workspace = await tx.workspace.create({
      data: { name: 'Acme Product' },
    });

    for (const spec of USER_SPECS) {
      await tx.workspaceMember.create({
        data: {
          workspaceId: workspace.id,
          userId: users[spec.key],
          role: spec.role,
        },
      });
    }

    const labelByName: Record<string, string> = {};
    for (const spec of LABEL_SPECS) {
      const label = await tx.label.create({
        data: { workspaceId: workspace.id, name: spec.name, color: spec.color },
      });
      labelByName[spec.name] = label.id;
    }

    const project = await tx.project.create({
      data: {
        workspaceId: workspace.id,
        name: 'Website relaunch',
        description: 'Q4 marketing site and collaborative board launch',
      },
    });

    const board = await tx.board.create({
      data: {
        workspaceId: workspace.id,
        projectId: project.id,
        name: 'Sprint 12',
      },
    });

    const columns: Record<string, string> = {};
    const colPositions = keysAfter(null, COLUMN_NAMES.length);
    for (let i = 0; i < COLUMN_NAMES.length; i++) {
      const name = COLUMN_NAMES[i];
      const position = colPositions[i];
      if (!name || !position) throw new Error('Failed to build column seed');
      const column = await tx.column.create({
        data: { boardId: board.id, name, position },
      });
      columns[name] = column.id;
    }

    const tasks: Record<string, string> = {};
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    for (const columnName of COLUMN_NAMES) {
      const columnId = columns[columnName];
      if (!columnId) throw new Error(`Missing seeded column: ${columnName}`);
      const columnTasks = TASK_SPECS.filter((t) => t.column === columnName);
      const positions = keysAfter(null, columnTasks.length);

      for (let i = 0; i < columnTasks.length; i++) {
        const spec = columnTasks[i];
        const position = positions[i];
        if (!spec || !position) throw new Error('Failed to build task seed');

        const labelLinks = spec.labels.map((labelName) => {
          const labelId = labelByName[labelName];
          if (!labelId) throw new Error(`Missing seeded label: ${labelName}`);
          return { labelId };
        });

        const task = await tx.task.create({
          data: {
            workspaceId: workspace.id,
            boardId: board.id,
            columnId,
            title: spec.title,
            description: spec.description,
            position,
            priority: spec.priority,
            dueDate: spec.dueDays !== undefined ? new Date(now + spec.dueDays * dayMs) : null,
            assigneeId: spec.assignee ? users[spec.assignee] : null,
            creatorId: users.alice,
            labels: { create: labelLinks },
          },
        });
        tasks[task.title] = task.id;
      }
    }

    return {
      users,
      workspaceId: workspace.id,
      projectId: project.id,
      boardId: board.id,
      columns,
      tasks,
    };
  });
}
