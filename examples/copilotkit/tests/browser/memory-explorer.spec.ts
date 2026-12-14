import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
test('real scoped Wiki API renders safe Markdown, filters, dashboard and isolates Bots', async ({ page }) => {
  test.skip(process.env.GRAPH_MEMORY_TEST !== '1', 'real graph application fixture');
  const external: string[] = [];
  page.on('request', r => { if (r.url().includes('example.invalid')) external.push(r.url()); });
  await page.goto('/');
  await page.getByLabel('存取金鑰').fill('owner-secret');
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  const list = page.getByRole('list', { name: 'Wiki pages', exact: true });
  await expect(list).toContainText('A private'); await expect(list).toContainText('Shared same');
  await expect(list).not.toContainText('B secret'); await expect(list).not.toContainText('C secret');
  await page.locator('.memory-graph circle').first().click();
  await list.getByRole('button', { name: /A private/ }).click();
  const wiki = page.getByRole('article', { name: 'Wiki Viewer' });
  await expect(wiki).toContainText('Revision:'); await expect(wiki).toContainText('unverified');
  await expect(wiki).toContainText('Provenance'); await expect(wiki).toContainText('broken / unavailable');
  await expect(wiki.locator('script, img, iframe, a[href^="javascript:"]')).toHaveCount(0);
  expect(external).toEqual([]);
  const transform = page.locator('.memory-graph > g');
  const beforeZoom = await transform.getAttribute('transform');
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(transform).not.toHaveAttribute('transform', beforeZoom!);
  await page.getByRole('button', { name: 'Fit graph', exact: true }).click();
  await page.getByRole('button', { name: 'Shared', exact: true }).click();
  await expect(list).not.toContainText('A private'); await expect(wiki).toHaveCount(0);
  await page.getByLabel('Memory Search', { exact: true }).fill('資料庫'); await expect(list).toContainText('Shared same');
  await page.getByLabel('Page type').selectOption('entity'); await expect(page.getByText('沒有符合條件的記憶。')).toBeVisible();
  await page.getByLabel('Page type').selectOption(''); await page.getByLabel('Memory Search', { exact: true }).fill('');
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page.getByLabel('Memory Bot').selectOption('b'); await expect(list).toContainText('B secret'); await expect(list).not.toContainText('A private');
  await expect(page.getByRole('region', { name: 'Memory Evolution Dashboard' })).toContainText('pending:');
  await page.setViewportSize({ width: 390, height: 844 }); await expect(list).toBeVisible();
  await page.getByRole('button', { name: '工作空間導覽' }).click(); await page.getByRole('button', { name: 'Bot Manager', exact: true }).click();
  await page.getByRole('button', { name: '登出', exact: true }).click();
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toHaveCount(0);
  await page.getByLabel('存取金鑰').fill('other-secret');
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByRole('button', { name: '工作空間導覽' }).click();
  await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  await expect(list).toContainText('C secret'); await expect(list).not.toContainText('Shared same');
  const cPage = list.getByRole('button', { name: /C secret/ }); await cPage.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toContainText('C secret');
});

test('native run publishes durable compiled knowledge to the real explorer', async ({ page }) => {
  test.skip(process.env.GRAPH_MEMORY_TEST !== '1', 'real graph application fixture');
  await page.goto('/'); await page.getByLabel('存取金鑰').fill('owner-secret');
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const chat = page.locator('section[data-thread-id]:visible');
  await expect(chat.getByRole('status')).toHaveText('已連線');
  await chat.locator('textarea').fill('research graph memory'); await chat.locator('textarea').press('Enter');
  await expect(chat).toContainText('PostgreSQL write ahead logging');
  await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh memory', exact: true }).click();
    await expect(page.getByRole('list', { name: 'Wiki pages', exact: true })).toContainText('Learned Alpha', { timeout: 3000 });
  }).toPass({ timeout: 60000 });
  await page.getByRole('list', { name: 'Wiki pages', exact: true }).getByRole('button', { name: /Learned Alpha/ }).click();
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toContainText('PostgreSQL write ahead logging');
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toContainText('thread');
  await page.getByRole('article', { name: 'Wiki Viewer' }).getByRole('button', { name: /A private/ }).click();
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toContainText('A private');
  await page.getByRole('list', { name: 'Wiki pages', exact: true }).getByRole('button', { name: /Learned Alpha/ }).click();
  await page.getByRole('button', { name: 'Load neighbors', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Knowledge graph' })).toContainText('links');
  await page.screenshot({ path: 'test-results/memory-explorer.png', fullPage: true });
  const fixture = JSON.parse(readFileSync('node_modules/.cache/graph-fixture.json', 'utf8'));
  const db = new DatabaseSync(`${fixture.root}/wiki.sqlite`);
  const source = db.prepare("SELECT source FROM ingest_jobs WHERE state='completed' ORDER BY rowid DESC LIMIT 1").get()!;
  db.close();
  execFileSync(process.execPath, ['--import', 'tsx', 'server/graph/ingest-cli.ts', fixture.root, fixture.configPath, 'delete', String(source.source)]);
  await page.getByRole('button', { name: 'Refresh memory', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Wiki pages', exact: true })).not.toContainText('Learned Alpha');
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toHaveCount(0);
});

test('UI clears delayed private responses, pages live windows and handles unavailable/denied states', async ({ page }) => {
  let release: (() => void) | undefined;
  let delayed = false, denied = false;
  await page.route('**/api/bots', r => r.fulfill({ json: ['a', 'b'] }));
  await page.route('**/api/bots/options', r => r.fulfill({ status: 503, json: {} }));
  const summary = (title: string) => ({ id: `bot_private:${title}`, pageId: title, title, visibility: 'bot_private', type: 'note', verification: 'unverified' });
  await page.route('**/api/graph/**', async route => {
    const url = new URL(route.request().url());
    if (denied) { await route.fulfill({ status: 404, json: {} }); return; }
    if (url.pathname.endsWith('/network') || url.pathname.endsWith('/pages')) {
      const title = url.searchParams.has('cursor') ? 'Second' : url.searchParams.get('scope') === 'project_shared' ? 'Shared' : 'Private';
      if (delayed && title === 'Private' && url.pathname.endsWith('/network')) await new Promise<void>(resolve => { release = resolve; });
      await route.fulfill({ json: { nodes: [summary(title)], pages: [summary(title)], partial: false, edges: [], nextCursor: title === 'Private' ? 'next' : null, truncated: title === 'Private' } }).catch(() => undefined);
    } else if (url.pathname.endsWith('/facts')) await route.fulfill({ json: { subjects: [], edges: [], nextCursor: null, partial: false } });
    else if (url.pathname.endsWith('/stats')) await route.fulfill({ json: { pages: 1, edges: 0, private: 1, shared: 0, partial: false } });
    else await route.fulfill({ status: 503, json: { status: 'unavailable' } });
  });
  await page.goto('/'); await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  const list = page.getByRole('list', { name: 'Wiki pages', exact: true });
  await expect(list).toContainText('Private');
  await page.getByRole('button', { name: /Load more/ }).click();
  await expect(page.locator('.memory-graph')).toContainText('Second');
  await expect(list).toContainText('Private');
  await page.getByRole('button', { name: /Wiki next page/ }).click(); await expect(list).toContainText('Second'); await expect(list).not.toContainText('Private');
  delayed = true; await page.getByRole('button', { name: 'Refresh memory', exact: true }).click();
  await expect.poll(() => Boolean(release)).toBe(true);
  await page.getByRole('button', { name: 'Shared', exact: true }).click(); await expect(list).toContainText('Shared');
  release!(); await expect(list).not.toContainText('Private');
  await expect(page.getByRole('region', { name: 'Memory Evolution Dashboard' })).toContainText('not available');
  denied = true; await page.getByRole('button', { name: 'Refresh memory', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Unauthorized'); await expect(list).toHaveCount(0);
});

test('Explorer MVP: graph/list edge selection, parallel & self-loop edges, drag vs click, Wiki/Subject details, and paginated Event Focus', async ({ page }) => {
  await page.route('**/api/bots', r => r.fulfill({ json: ['a', 'b'] }));
  await page.route('**/api/bots/options', r => r.fulfill({ status: 503, json: {} }));

  const subA1 = { subjectId: 'a1', canonicalName: 'Subject A1', type: 'system', wikiPageId: 'wiki_a', sectionKey: 'sec_a1', visibility: 'bot_private' };
  const subA2 = { subjectId: 'a2', canonicalName: 'Subject A2', type: 'component', wikiPageId: 'wiki_a', parentSubjectId: 'a1', sectionKey: 'sec_a2', visibility: 'bot_private' };
  const subB1 = { subjectId: 'b1', canonicalName: 'Subject B1', type: 'person', wikiPageId: 'wiki_b', sectionKey: 'sec_b1', visibility: 'bot_private' };
  const subC1 = { subjectId: 'c1', canonicalName: 'Subject C1', type: 'document', wikiPageId: 'wiki_c', sectionKey: 'sec_c1', visibility: 'bot_private' };

  const mkEdge = (edgeId: string, from: typeof subA1, to: typeof subA1, relation: string, relationLabel: string, description: string, eventId: string) => ({
    edgeId, visibility: 'bot_private', eventId, fromSubjectId: from.subjectId, toSubjectId: to.subjectId,
    fromSubject: from, toSubject: to, relation, relationLabel, relationType: 'action', description, factKind: 'event',
    time: { occurredFrom: '2026-11-03T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' },
    recordedAt: '2026-11-03T09:00:00.000Z', certainty: 'reported', status: 'active', attribution: 'user_stated',
    semanticHash: 'a'.repeat(64), view: 'event',
    evidence: [{ sourceId: '00000000-0000-4000-8000-000000000001', sourceVersion: 1, quote: description, quoteHash: 'b'.repeat(64), position: 0, attribution: 'user_stated' }],
    evidenceStart: 0, evidenceTotal: 1, provenance: [{ kind: 'document', botId: 'a', sourceId: '00000000-0000-4000-8000-000000000001', version: 1, hash: 'h', title: 'Doc 1' }],
    provenanceTotal: 1, changes: [],
  });

  const eA1B1_1 = mkEdge('edge_a1_b1_1', subA1, subB1, 'reported_issue', '回報延遲', 'A1 向 B1 回報延遲', 'event_e1');
  const eA1B1_2 = mkEdge('edge_a1_b1_2', subA1, subB1, 'related_to', '補充追蹤', 'A1 與 B1 補充追蹤', 'event_e1');
  const eA2B1 = mkEdge('edge_a2_b1', subA2, subB1, 'caused_degradation', '快取失效', 'A2 造成 B1 異常', 'event_e1');
  const eB1C1 = mkEdge('edge_b1_c1', subB1, subC1, 'delivered_to', '交付檢討', 'B1 交付檢討給 C1', 'event_e1');
  const eA1A2 = mkEdge('edge_a1_a2', subA1, subA2, 'related_to', '同頁關聯', 'A1 依賴同頁 A2', 'event_e1');
  const eE2Only = mkEdge('edge_e2_only', subB1, subA1, 'rolled_back', 'E2 專屬回滾', '僅屬於 E2 的邊', 'event_e2');

  const eventE1 = { eventId: 'event_e1', visibility: 'bot_private', title: 'Event E1 Incident', summary: 'E1 首個敘事摘要', time: { occurredFrom: '2026-11-03T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' } };
  const eventE2 = { eventId: 'event_e2', visibility: 'bot_private', title: 'Event E2 Rollback', summary: 'E2 摘要', time: { occurredFrom: '2026-11-04T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' } };

  const wikiA = { id: 'bot_private:wiki_a', pageId: 'wiki_a', title: 'Wiki A', visibility: 'bot_private', type: 'entity', verification: 'verified' };
  const wikiB = { id: 'bot_private:wiki_b', pageId: 'wiki_b', title: 'Wiki B', visibility: 'bot_private', type: 'entity', verification: 'verified' };
  const wikiC = { id: 'bot_private:wiki_c', pageId: 'wiki_c', title: 'Wiki C', visibility: 'bot_private', type: 'document', verification: 'unverified' };

  const allEdges = [eA1B1_1, eA1B1_2, eA2B1, eB1C1, eA1A2, eE2Only];

  await page.route('**/api/graph/**', async route => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p.endsWith('/network')) {
      // Initial global window only has Wiki A and Wiki B (Wiki C / Subject C1 is NOT in global window)
      await route.fulfill({ json: { nodes: [wikiA, wikiB], edges: [{ source: wikiA.id, target: wikiB.id }], subjects: [subA1, subA2, subB1], factEdges: [eA1B1_1, eA1B1_2, eA1A2], nextCursor: null, truncated: false } });
    } else if (p.endsWith('/pages') || p.endsWith('/search')) {
      const q = url.searchParams.get('q') ?? '';
      const pages = [wikiA, wikiB].filter(w => !q || w.title.toLowerCase().includes(q.toLowerCase()));
      await route.fulfill({ json: { pages, nextCursor: null, partial: false } });
    } else if (p.includes('/pages/bot_private/')) {
      const id = p.split('/').pop()!;
      const meta = id === 'wiki_a' ? wikiA : id === 'wiki_b' ? wikiB : wikiC;
      await route.fulfill({ json: { ...meta, revisionId: 'rev-1', tags: [], body: `# ${meta.title}\n## Subject A1\nA1 details.\n## Subject A2\nA2 details.`, related: [], provenance: [] } });
    } else if (p.endsWith('/facts')) {
      const eventId = url.searchParams.get('eventId');
      const edgeId = url.searchParams.get('edgeId');
      const pageId = url.searchParams.get('pageId');
      const subjectId = url.searchParams.get('subjectId');
      const cursor = url.searchParams.get('cursor');
      if (eventId === 'event_e1') {
        // Multi-page pagination for Event E1 including off-window C1, excluding E2-only edge
        if (!cursor) {
          await route.fulfill({ json: { subjects: [subA1, subA2, subB1], edges: [eA1B1_1, eA1B1_2, eA2B1], nextCursor: 'page2', partial: true } });
        } else {
          await route.fulfill({ json: { subjects: [subA1, subA2, subB1, subC1], edges: [eB1C1, eA1A2], nextCursor: null, partial: false } });
        }
      } else if (edgeId) {
        const found = allEdges.filter(e => e.edgeId === edgeId);
        await route.fulfill({ json: { subjects: [subA1, subA2, subB1, subC1], edges: found, nextCursor: null, partial: false } });
      } else if (pageId === 'wiki_a') {
        await route.fulfill({ json: { subjects: [subA1, subA2], edges: [eA1B1_1, eA1B1_2, eA2B1, eA1A2], nextCursor: null, partial: false } });
      } else if (subjectId) {
        const found = allEdges.filter(e => e.fromSubjectId === subjectId || e.toSubjectId === subjectId);
        await route.fulfill({ json: { subjects: [subA1, subA2, subB1, subC1].filter(s => s.subjectId === subjectId), edges: found, nextCursor: null, partial: false } });
      } else {
        await route.fulfill({ json: { subjects: [subA1, subA2, subB1], edges: [eA1B1_1, eA1B1_2, eA1A2], nextCursor: null, partial: false } });
      }
    } else if (p.endsWith('/events')) {
      const subjectId = url.searchParams.get('subjectId');
      const edgeId = url.searchParams.get('edgeId');
      if (edgeId === 'edge_a1_b1_1') {
        await route.fulfill({ json: { events: [eventE1, eventE2], nextCursor: null, partial: false } });
      } else if (subjectId === 'a1' || subjectId === 'a2') {
        // Both A1 and A2 return eventE1 to verify Wiki-level deduplication
        await route.fulfill({ json: { events: [eventE1], nextCursor: null, partial: false } });
      } else {
        await route.fulfill({ json: { events: [], nextCursor: null, partial: false } });
      }
    } else if (p.endsWith('/sources')) {
      await route.fulfill({ json: { sources: [{ sourceId: '00000000-0000-4000-8000-000000000001', sourceVersion: 1, visibility: 'bot_private', provenance: { kind: 'document', botId: 'a', sourceId: '00000000-0000-4000-8000-000000000001', version: 1, hash: 'h', title: 'Doc 1' }, availability: 'unavailable' }], nextCursor: null, partial: false } });
    } else if (p.endsWith('/stats')) {
      await route.fulfill({ json: { pages: 2, edges: 1, private: 2, shared: 0, partial: false } });
    } else {
      await route.fulfill({ status: 503, json: { status: 'unavailable' } });
    }
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  const detail = page.getByRole('region', { name: 'Memory detail', exact: true });
  const graphRegion = page.getByRole('region', { name: 'Knowledge graph', exact: true });

  // 1. Parallel edges and self-loop edge are all present and selectable in global graph
  await expect(page.locator('.memory-graph .memory-graph-edge')).toHaveCount(3);
  await page.locator('.memory-graph .memory-graph-edge[data-edge-id="edge_a1_a2"] path').first().click();
  await expect(detail.getByRole('article', { name: 'Fact Edge Detail' })).toContainText('同頁關聯');
  await expect(detail.getByRole('article', { name: 'Fact Edge Detail' })).toContainText('A1 依賴同頁 A2');

  // 2. Dragging a node does NOT switch selection away from the currently selected edge
  const nodeBox = await page.locator('.memory-graph .memory-graph-node[data-wiki-key="bot_private:wiki_b"] circle').first().boundingBox();
  if (nodeBox) {
    await page.mouse.move(nodeBox.x + nodeBox.width / 2, nodeBox.y + nodeBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(nodeBox.x + nodeBox.width / 2 + 45, nodeBox.y + nodeBox.height / 2 + 25, { steps: 5 });
    await page.mouse.up();
  }
  await expect(detail.getByRole('article', { name: 'Fact Edge Detail' })).toContainText('同頁關聯');

  // 3. Search Wiki A, open Wiki A detail, verify A1 & A2 independent exploration and deduplicated Related Events
  await page.getByLabel('Memory Search', { exact: true }).fill('Wiki A');
  await expect(page.getByRole('list', { name: 'Wiki pages', exact: true })).not.toContainText('Wiki B');
  await page.getByRole('list', { name: 'Wiki pages', exact: true }).getByRole('button', { name: /Wiki A/ }).click();
  const wikiSubjects = detail.getByRole('region', { name: 'Wiki Subjects', exact: true });
  await expect(wikiSubjects).toContainText('Subject A1');
  await expect(wikiSubjects).toContainText('Subject A2');

  const wikiEvents = detail.getByRole('region', { name: 'Wiki Related Events', exact: true });
  await wikiEvents.locator('summary').first().click();
  await expect(wikiEvents.locator('[data-event-key="bot_private:event_e1"]')).toHaveCount(1);

  // 4. Enter Event Focus Mode on Event E1: loads paginated members including C1, excludes E2-only edge
  await wikiEvents.getByRole('button', { name: 'Show in graph' }).first().click();
  await expect(graphRegion).toHaveAttribute('data-mode', 'event-focus');
  await expect(graphRegion).toContainText('4 Subject nodes / 5 member edges');
  await expect(graphRegion.locator('[data-subject-id="c1"]')).toHaveCount(1);
  await expect(graphRegion.locator('[data-edge-id="edge_e2_only"]')).toHaveCount(0);

  // 5. Clicking Subject C1 inside Event Focus opens Subject Detail WITHOUT exiting Event Focus
  await graphRegion.locator('[data-subject-id="c1"] circle').first().click({ force: true });
  await expect(graphRegion).toHaveAttribute('data-mode', 'event-focus');
  await expect(detail.getByRole('article', { name: 'Subject Detail' })).toContainText('Subject C1');

  // 6. Back to global graph restores original search query & global graph window
  await graphRegion.getByRole('button', { name: 'Back to global graph', exact: true }).click();
  await expect(graphRegion).not.toHaveAttribute('data-mode', 'event-focus');
  await expect(page.getByLabel('Memory Search', { exact: true })).toHaveValue('Wiki A');
  await expect(page.locator('.memory-graph .memory-graph-node')).toHaveCount(2);
});
