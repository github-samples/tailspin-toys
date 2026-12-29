import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface QueryResult {
    columns: string[];
    rows: Record<string, unknown>[];
    truncated: boolean;
}

interface CanvasDefinition {
    actions: {
        name: string;
        handler: (ctx: { input: { query: unknown } }) => Promise<QueryResult>;
    }[];
    open: (ctx: { instanceId: string }) => Promise<{ url: string }>;
    onClose: (ctx: { instanceId: string }) => Promise<void>;
}

const host = vi.hoisted(() => ({
    joinSession: vi.fn<(options: { canvases: CanvasDefinition[] }) => Promise<void>>(),
    createCanvas: (definition: CanvasDefinition): CanvasDefinition => definition,
}));

vi.mock('@github/copilot-sdk/extension', () => ({
    ...host,
    CanvasError: class extends Error {
        constructor(public code: string, message: string) {
            super(message);
        }
    },
}));

await import('./extension.mjs');
const canvas = host.joinSession.mock.calls[0][0].canvases[0];
const runQuery = canvas.actions.find((action) => action.name === 'run_query')!;
const instance = { instanceId: 'read-only-test' };

describe('Database Explorer default database', () => {
    let directory: string;
    let defaultCanvas: CanvasDefinition;
    const defaultInstance = { instanceId: 'default-database-test' };

    beforeAll(async () => {
        directory = mkdtempSync(join(tmpdir(), 'database-explorer-default-'));
        const extensionDirectory = join(directory, '.github', 'extensions', 'database-explorer');
        mkdirSync(extensionDirectory, { recursive: true });
        const extensionPath = join(extensionDirectory, 'extension.mjs');
        copyFileSync(new URL('./extension.mjs', import.meta.url), extensionPath);
        const fixture = new DatabaseSync(join(directory, 'tailspin.db'));
        try {
            fixture.exec("CREATE TABLE games (title TEXT); INSERT INTO games VALUES ('Default game');");
        } finally {
            fixture.close();
        }
        await import(/* @vite-ignore */ pathToFileURL(extensionPath).href);
        defaultCanvas = host.joinSession.mock.calls.at(-1)![0].canvases[0];
    });

    beforeEach(() => {
        vi.stubEnv('DATABASE_URL', undefined);
    });

    afterEach(async () => {
        await defaultCanvas.onClose(defaultInstance);
        vi.unstubAllEnvs();
    });

    afterAll(() => {
        rmSync(directory, { recursive: true, force: true });
    });

    it.each(['canvas', 'HTTP'] as const)('reads the project-root database through %s without DATABASE_URL', async (entrypoint) => {
        let result: QueryResult;
        if (entrypoint === 'canvas') {
            const action = defaultCanvas.actions.find((action) => action.name === 'run_query')!;
            result = await action.handler({ input: { query: 'SELECT title FROM games' } });
        } else {
            const { url } = await defaultCanvas.open(defaultInstance);
            const tables = await fetch(new URL('api/tables', url));
            expect(tables.status).toBe(200);
            expect((await tables.json()).rows).toEqual([{ name: 'games', type: 'table' }]);
            const response = await fetch(new URL('api/query', url), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: 'SELECT title FROM games' }),
            });
            expect(response.status).toBe(200);
            result = await response.json();
        }
        expect(result).toEqual({
            columns: ['title'],
            rows: [{ title: 'Default game' }],
            truncated: false,
        });
    });
});

describe.each(['canvas', 'HTTP'] as const)('Database Explorer %s queries', (entrypoint) => {
    let directory: string;
    let fixture: DatabaseSync;
    let serverUrl: string;

    beforeEach(async () => {
        directory = mkdtempSync(join(tmpdir(), 'database-explorer-'));
        const path = join(directory, 'fixture.db');
        fixture = new DatabaseSync(path);
        fixture.exec(`
            CREATE TABLE games (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
            INSERT INTO games VALUES (1, 'Code Quest'), (2, 'Bug Hunt');
        `);
        vi.stubEnv('DATABASE_URL', pathToFileURL(path).href);
        if (entrypoint === 'HTTP') {
            serverUrl = (await canvas.open(instance)).url;
        }
    });

    afterEach(async () => {
        await canvas.onClose(instance);
        fixture.close();
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
    });

    async function query(sql: unknown): Promise<QueryResult> {
        if (entrypoint === 'canvas') {
            return runQuery.handler({ input: { query: sql } });
        }
        const response = await fetch(new URL('api/query', serverUrl), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: sql }),
        });
        const result = await response.json();
        if (!response.ok) {
            expect(response.status).toBe(400);
            throw new Error(result.error);
        }
        return result;
    }

    function snapshot(): unknown {
        return {
            rows: fixture.prepare('SELECT * FROM games ORDER BY id').all(),
            schema: fixture.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all(),
        };
    }

    it.each([
        "SELECT title FROM games WHERE 'text; -- /* comment */' = 'text; -- /* comment */' ORDER BY id",
        '-- Inspect games\nWITH selected AS (SELECT * FROM games) SELECT title FROM selected ORDER BY id; /* end */',
    ])('returns fixture data for a read-only query: %s', async (sql) => {
        expect(await query(sql)).toEqual({
            columns: ['title'],
            rows: [{ title: 'Code Quest' }, { title: 'Bug Hunt' }],
            truncated: false,
        });
    });

    it.each([
        'WITH selected AS (SELECT id FROM games) DELETE FROM games WHERE id IN (SELECT id FROM selected)',
        "WITH selected AS (SELECT id FROM games) UPDATE games SET title = 'Changed' WHERE id IN (SELECT id FROM selected)",
        "WITH selected AS (SELECT 3 AS id) INSERT INTO games SELECT id, 'New game' FROM selected",
    ])('rejects a CTE write without changing rows or schema: %s', async (sql) => {
        const before = snapshot();
        const result = query(sql);
        await expect(result).rejects.toThrow(/readonly/i);
        if (entrypoint === 'canvas') {
            await expect(result).rejects.toMatchObject({ code: 'database_query_invalid' });
        }
        expect(snapshot()).toEqual(before);
        expect((await query('SELECT title FROM games ORDER BY id')).rows).toHaveLength(2);
    });

    it.each([
        ['DROP TABLE games', /Only read-only/],
        ['SELECT title FROM games; DELETE FROM games', /one SQL statement/],
        ['', /Enter a SQL query/],
        [null, /Enter a SQL query/],
    ])('rejects invalid input without changing rows or schema: %s', async (sql, message) => {
        const before = snapshot();
        await expect(query(sql)).rejects.toThrow(message);
        expect(snapshot()).toEqual(before);
    });

    it('preserves empty result columns and the display row limit', async () => {
        expect(await query('SELECT title FROM games WHERE id = 0')).toEqual({
            columns: ['title'], rows: [], truncated: false,
        });
        const result = await query(
            'WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 251) SELECT n FROM numbers',
        );
        expect(result.columns).toEqual(['n']);
        expect(result.rows).toHaveLength(250);
        expect(result.rows[249]).toEqual({ n: 250 });
        expect(result.truncated).toBe(true);
    });

    it('does not create a missing database', async () => {
        const path = join(directory, 'missing.db');
        vi.stubEnv('DATABASE_URL', `file:${path}`);
        if (entrypoint === 'HTTP') {
            await canvas.onClose(instance);
            serverUrl = (await canvas.open(instance)).url;
        }
        await expect(query('SELECT 1')).rejects.toThrow(/unable to open database/i);
        expect(existsSync(path)).toBe(false);
    });
});
