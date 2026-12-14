import { describe, expect, it } from 'vitest';
import { prisma } from './lib/prisma';
import { seedDemo } from './seed/demo';

async function createTestBoardContext() {
  const user = await prisma.user.create({
    data: {
      email: 'tester@test.dev',
      name: 'Tester',
      passwordHash: 'not-used-here',
    },
  });
  const workspace = await prisma.workspace.create({ data: { name: 'Test Workspace' } });
  const project = await prisma.project.create({
    data: { workspaceId: workspace.id, name: 'Test Project' },
  });
  const board = await prisma.board.create({
    data: { workspaceId: workspace.id, projectId: project.id, name: 'Test Board' },
  });
  const column = await prisma.column.create({
    data: { boardId: board.id, name: 'To Do', position: 'V' },
  });
  return { user, workspace, board, column };
}

describe('database schema, collation and search trigger', () => {
  it('orders task positions with COLLATE "C" matching JavaScript sort', async () => {
    const { user, workspace, board, column } = await createTestBoardContext();
    const inputPositions = ['a', 'B', 'a0V'];

    for (const position of inputPositions) {
      await prisma.task.create({
        data: {
          workspaceId: workspace.id,
          boardId: board.id,
          columnId: column.id,
          title: `Task ${position}`,
          position,
          creatorId: user.id,
        },
      });
    }

    const rows = await prisma.$queryRaw<Array<{ position: string }>>`
      SELECT position
      FROM "Task"
      WHERE "columnId" = ${column.id}::uuid
      ORDER BY position COLLATE "C", id
    `;

    expect(rows.map((r) => r.position)).toEqual([...inputPositions].sort());
    expect(rows.map((r) => r.position)).toEqual(['B', 'a', 'a0V']);
  });

  it('populates and updates Task.search via task_search_trigger', async () => {
    const { user, workspace, board, column } = await createTestBoardContext();

    const task = await prisma.task.create({
      data: {
        workspaceId: workspace.id,
        boardId: board.id,
        columnId: column.id,
        title: 'Fix login redirect',
        description: 'Preserve redirect path after auth',
        position: 'V',
        creatorId: user.id,
      },
    });

    const initialMatches = await prisma.$queryRaw<Array<{ title: string }>>`
      SELECT title
      FROM "Task"
      WHERE "workspaceId" = ${workspace.id}::uuid
        AND search @@ websearch_to_tsquery('english', 'login')
    `;
    expect(initialMatches).toEqual([{ title: 'Fix login redirect' }]);

    await prisma.task.update({
      where: { id: task.id },
      data: { title: 'Polish sidebar spacing' },
    });

    const oldMatches = await prisma.$queryRaw<Array<{ title: string }>>`
      SELECT title
      FROM "Task"
      WHERE "workspaceId" = ${workspace.id}::uuid
        AND search @@ websearch_to_tsquery('english', 'login')
    `;
    expect(oldMatches).toEqual([]);

    const updatedMatches = await prisma.$queryRaw<Array<{ title: string }>>`
      SELECT title
      FROM "Task"
      WHERE "workspaceId" = ${workspace.id}::uuid
        AND search @@ websearch_to_tsquery('english', 'sidebar')
    `;
    expect(updatedMatches).toEqual([{ title: 'Polish sidebar spacing' }]);
  });

  it('seeds demo workspace with searchable Fix login redirect task', async () => {
    const seed = await seedDemo(prisma);
    expect(Object.keys(seed.columns)).toHaveLength(4);
    expect(Object.keys(seed.tasks)).toHaveLength(15);

    const matches = await prisma.$queryRaw<Array<{ title: string }>>`
      SELECT title
      FROM "Task"
      WHERE "workspaceId" = ${seed.workspaceId}::uuid
        AND search @@ websearch_to_tsquery('english', 'login')
      ORDER BY ts_rank(search, websearch_to_tsquery('english', 'login')) DESC
    `;
    expect(matches).toEqual([
      { title: 'Fix login redirect' },
      { title: 'Add rate limit headers to auth' },
    ]);
  });
});
