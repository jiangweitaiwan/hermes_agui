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
  await expect(wiki).toContainText('unverified');
  await expect(wiki).toContainText('broken / unavailable');
  await expect(wiki.locator('script, img, iframe, a[href^="javascript:"]')).toHaveCount(0);
  await page.getByRole('region', { name: 'Raw Data' }).locator('summary').click();
  await expect(page.getByRole('region', { name: 'Raw Data' })).toContainText('Revision:');
  await expect(page.getByRole('region', { name: 'Raw Data' })).toContainText('Provenance');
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

test('native stream waits for explicit Snapshot admission before Explorer publication', async ({ page }) => {
  test.skip(process.env.GRAPH_MEMORY_TEST !== '1', 'real graph application fixture');
  await page.goto('/'); await page.getByLabel('存取金鑰').fill('owner-secret');
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const chat = page.locator('section[data-thread-id]:visible');
  await expect(chat.getByRole('status')).toHaveText('已連線');
  await chat.locator('textarea').fill('research graph memory'); await chat.locator('textarea').press('Enter');
  await expect(chat).toContainText('PostgreSQL write ahead logging');
  const threadId=await chat.getAttribute('data-thread-id');
  const admitted=await page.request.post('/api/testing/session-finalize',{headers:{'x-fixture-token':'synthetic-host-export'},data:{threadId}});
  expect(admitted.status()).toBe(200);
  expect(await admitted.json()).toMatchObject({snapshotVersion:1,messageCount:2});

  await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh memory', exact: true }).click();
    await expect(page.getByRole('list', { name: 'Wiki pages', exact: true })).toContainText('Learned Alpha', { timeout: 3000 });
  }).toPass({ timeout: 60000 });
  await page.getByRole('list', { name: 'Wiki pages', exact: true }).getByRole('button', { name: /Learned Alpha/ }).click();
  await expect(page.getByRole('article', { name: 'Wiki Viewer' })).toContainText('PostgreSQL write ahead logging');
  await page.getByRole('region', { name: 'Raw Data', exact: true }).locator('summary').click();
  await expect(page.getByRole('region', { name: 'Provenance', exact: true })).toContainText('thread');
  await page.getByRole('list', { name: 'Wiki pages', exact: true }).getByRole('button', { name: /A private/ }).click();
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

test('Explorer V2 (A01-A04, A07, A08, A10): three-layer Wiki/Event focus, context preservation, shared fetch, Raw Data, and unique SVG markers', async ({ page }) => {
  await page.route('**/api/bots', r => r.fulfill({ json: ['a', 'b'] }));
  await page.route('**/api/bots/options', r => r.fulfill({ status: 503, json: {} }));

  const subA1 = { subjectId: 'a1', canonicalName: 'Subject A1', type: 'system', wikiPageId: 'wiki_a', sectionKey: 'sec_a1', visibility: 'bot_private' };
  const subA2 = { subjectId: 'a2', canonicalName: 'Subject A2', type: 'component', wikiPageId: 'wiki_a', parentSubjectId: 'a1', sectionKey: 'sec_a2', visibility: 'bot_private' };
  const subOrphan = { subjectId: 'a3', canonicalName: 'Orphan A3', type: 'note', wikiPageId: 'wiki_a', sectionKey: 'sec_a3', visibility: 'bot_private' };
  const subB1 = { subjectId: 'b1', canonicalName: 'Subject B1', type: 'person', wikiPageId: 'wiki_b', sectionKey: 'sec_b1', visibility: 'bot_private' };
  const subC1 = { subjectId: 'c1', canonicalName: 'Subject C1', type: 'document', wikiPageId: 'wiki_c', sectionKey: 'sec_c1', visibility: 'bot_private' };

  const mkEdge = (edgeId: string, from: typeof subA1, to: typeof subA1, relation: string, relationLabel: string, description: string, eventId: string, evidenceTotal = 1) => ({
    edgeId, visibility: 'bot_private', eventId, fromSubjectId: from.subjectId, toSubjectId: to.subjectId,
    fromSubject: from, toSubject: to, relation, relationLabel, relationType: 'action', description, factKind: 'event',
    time: { occurredFrom: '2026-11-03T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' },
    recordedAt: '2026-11-03T09:00:00.000Z', certainty: 'reported', status: 'active', attribution: 'user_stated',
    semanticHash: 'a'.repeat(64), view: 'event',
    evidence: [{ sourceId: '00000000-0000-4000-8000-000000000001', sourceVersion: 1, quote: description, quoteHash: 'b'.repeat(64), position: 0, attribution: 'user_stated' }],
    evidenceStart: 0, evidenceTotal, provenance: [{ kind: 'document', botId: 'a', sourceId: '00000000-0000-4000-8000-000000000001', version: 1, hash: 'h', title: 'Doc 1' }],
    provenanceTotal: 1, changes: [],
  });

  const eA1B1_1 = mkEdge('edge_a1_b1_1', subA1, subB1, 'reported_issue', '回報延遲', 'A1 向 B1 回報延遲', 'event_e1', 5);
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
  let wikiAFactsFetches = 0;

  await page.route('**/api/graph/**', async route => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p.endsWith('/network')) {
      await route.fulfill({ json: { nodes: [wikiA, wikiB], edges: [{ source: wikiA.id, target: wikiB.id }], subjects: [subA1, subA2, subB1], factEdges: [eA1B1_1, eA1B1_2, eA1A2], nextCursor: null, truncated: false } });
    } else if (p.endsWith('/pages') || p.endsWith('/search')) {
      const q = url.searchParams.get('q') ?? '';
      const pages = [wikiA, wikiB].filter(w => !q || w.title.toLowerCase().includes(q.toLowerCase()));
      await route.fulfill({ json: { pages, nextCursor: null, partial: false } });
    } else if (p.includes('/pages/bot_private/')) {
      const id = p.split('/').pop()!;
      const meta = id === 'wiki_a' ? wikiA : id === 'wiki_b' ? wikiB : wikiC;
      await route.fulfill({ json: { ...meta, revisionId: 'rev-1', tags: ['core'], body: `# ${meta.title}\n## Subject A1\nA1 details.\n## Subject A2\nA2 details.`, related: [], provenance: [] } });
    } else if (p.endsWith('/facts')) {
      const eventId = url.searchParams.get('eventId');
      const edgeId = url.searchParams.get('edgeId');
      const pageId = url.searchParams.get('pageId');
      const subjectId = url.searchParams.get('subjectId');
      const cursor = url.searchParams.get('cursor');
      const evidenceStart = Number(url.searchParams.get('evidenceStart') ?? '0');
      if (eventId === 'event_e1') {
        if (!cursor) {
          await route.fulfill({ json: { subjects: [subA1, subA2, subB1], edges: [eA1B1_1, eA1B1_2, eA2B1], nextCursor: 'page2', partial: true } });
        } else {
          await route.fulfill({ json: { subjects: [subA1, subA2, subB1, subC1], edges: [eB1C1, eA1A2], nextCursor: null, partial: false } });
        }
      } else if (edgeId) {
        const found = allEdges
          .filter(e => e.edgeId === edgeId)
          .map(e => ({ ...e, evidenceStart }));
        await route.fulfill({ json: { subjects: [subA1, subA2, subB1, subC1], edges: found, nextCursor: null, partial: false } });
      } else if (pageId === 'wiki_a') {
        wikiAFactsFetches++;
        if (!cursor) {
          await route.fulfill({ json: { subjects: [subA1, subA2, subOrphan], edges: [eA1B1_1, eA1A2], nextCursor: 'wiki_page_2', partial: true } });
        } else {
          await route.fulfill({ json: { subjects: [subA1, subA2, subOrphan], edges: [eA1B1_2, eA2B1], nextCursor: null, partial: false } });
        }
      } else if (subjectId) {
        const found = allEdges.filter(e => e.fromSubjectId === subjectId || e.toSubjectId === subjectId);
        await route.fulfill({ json: { subjects: [subA1, subA2, subOrphan, subB1, subC1].filter(s => s.subjectId === subjectId), edges: found, nextCursor: null, partial: false } });
      } else {
        await route.fulfill({ json: { subjects: [subA1, subA2, subB1], edges: [eA1B1_1, eA1B1_2, eA1A2], nextCursor: null, partial: false } });
      }
    } else if (p.endsWith('/events')) {
      const subjectId = url.searchParams.get('subjectId');
      const edgeId = url.searchParams.get('edgeId');
      if (url.searchParams.get('eventId')) {
        await route.fulfill({ json: { events: [eventE1, eventE2].filter(e => e.eventId === url.searchParams.get('eventId')), nextCursor: null, partial: false } });
      } else if (edgeId === 'edge_a1_b1_1') {
        await route.fulfill({ json: { events: [eventE1, eventE2], nextCursor: null, partial: false } });
      } else if (subjectId === 'a1' || subjectId === 'a2') {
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
  const l1Graph = page.getByRole('region', { name: 'Knowledge graph', exact: true });
  const detail = page.getByRole('region', { name: 'Memory detail', exact: true });
  const focusGraph = page.getByRole('region', { name: 'Focus graph', exact: true });

  // Initially L3 is in "none" state
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'none');

  // Zoom L1 to verify L1 camera transform is preserved across all L2/L3 interactions (A03, A10)
  const l1Transform = l1Graph.locator('.memory-graph > g');
  await l1Graph.getByRole('button', { name: 'Zoom in', exact: true }).click();
  const zoomedL1Transform = await l1Transform.getAttribute('transform');

  // A01: Click Wiki A in L1 -> L2 shows Wiki A, L3 shows Wiki Focus (container, internal+orphan subjects, external B1, containment links, real facts)
  await l1Graph.locator('.memory-graph-node[data-wiki-key="bot_private:wiki_a"]').dispatchEvent('click');
  await expect(detail.getByRole('article', { name: 'Wiki Viewer' })).toContainText('Wiki A');
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'wiki');
  await expect(focusGraph.locator('[data-node-kind="wiki"]')).toHaveCount(1);
  await expect(focusGraph.locator('[data-subject-id="a1"][data-external="false"]')).toHaveCount(1);
  await expect(focusGraph.locator('[data-subject-id="a3"][data-external="false"]')).toHaveCount(1);
  await expect(focusGraph.locator('[data-subject-id="b1"][data-external="true"]')).toHaveCount(1);
  await expect(focusGraph.locator('.focus-containment-link')).toHaveCount(3);
  // Shared data: only 1 fetch to /facts?pageId=wiki_a (not 2!)
  expect(wikiAFactsFetches).toBe(1);

  // A10: Verify unique SVG marker IDs across L1 and L3 SVGs and independent zoom
  const markerIds = await page.locator('svg marker').evaluateAll(els => els.map(el => el.id));
  expect(markerIds.length).toBeGreaterThanOrEqual(6);
  expect(new Set(markerIds).size).toBe(markerIds.length);
  await focusGraph.getByRole('button', { name: 'Focus zoom in', exact: true }).click();
  const l3Transform = focusGraph.locator('.focus-graph-svg > g');
  const zoomedL3Transform = await l3Transform.getAttribute('transform');

  // A02: Clicking Subject and Edge in L3 updates L2 & highlight ONLY; L3 context, viewport, and fetch count do not change
  await focusGraph.locator('[data-subject-id="a1"]').dispatchEvent('click');
  await expect(detail.getByRole('article', { name: 'Subject Detail' })).toContainText('Subject A1');
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'wiki');
  await expect(l3Transform).toHaveAttribute('transform', zoomedL3Transform!);
  expect(wikiAFactsFetches).toBe(1);

  await focusGraph.locator('[data-edge-id="edge_a1_b1_1"]').dispatchEvent('click');
  const edgeDetail = detail.getByRole('article', { name: 'Fact Edge Detail' });
  await expect(edgeDetail).toContainText('A1 向 B1 回報延遲');
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'wiki');
  await expect(l3Transform).toHaveAttribute('transform', zoomedL3Transform!);
  expect(wikiAFactsFetches).toBe(1);

  // A08: Raw Data is collapsed by default; expanding shows technical metadata & Evidence pagination
  const rawPanel = edgeDetail.getByRole('region', { name: 'Raw Data' });
  await expect(rawPanel.locator('details')).not.toHaveAttribute('open', '');
  await rawPanel.locator('summary').click();
  await expect(rawPanel).toContainText('factKind: event');
  await expect(rawPanel).toContainText('Evidence 1–1 / 5');
  await rawPanel.getByRole('button', { name: '更多來源證據' }).click();
  await expect(rawPanel).toContainText('Evidence 5–5 / 5');

  // A07: Wiki Focus partial notice, Load more append, and Subject filter
  await expect(focusGraph).toContainText('Partial');
  await focusGraph.getByRole('button', { name: 'Load more facts' }).click();
  await expect(focusGraph.locator('.focus-graph-edge')).toHaveCount(4);
  await focusGraph.getByLabel('篩選本頁 Subject').selectOption('a2');
  await expect(focusGraph.locator('.focus-graph-edge')).toHaveCount(2);
  await focusGraph.getByLabel('篩選本頁 Subject').selectOption('');

  // A03: Click Show in graph on Event E1 -> L3 switches to Event Focus; L1 DOM & camera preserved!
  await edgeDetail.getByRole('button', { name: 'Show in graph' }).first().click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'event');
  await expect(focusGraph.locator('[data-subject-id="c1"]')).toHaveCount(1);
  await expect(focusGraph.locator('[data-edge-id="edge_e2_only"]')).toHaveCount(0);
  await expect(l1Transform).toHaveAttribute('transform', zoomedL1Transform!);

  // A04: Inside Event Focus, clicking shared edge edge_a1_b1_1 updates L2 WITHOUT auto-switching L3; Back restores Wiki A Focus
  await focusGraph.locator('[data-edge-id="edge_a1_b1_1"]').dispatchEvent('click');
  await expect(detail.getByRole('article', { name: 'Fact Edge Detail' })).toContainText('A1 向 B1 回報延遲');
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'event');
  await focusGraph.getByRole('button', { name: 'Back to previous focus', exact: true }).click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'wiki');
  await expect(l1Transform).toHaveAttribute('transform', zoomedL1Transform!);
});

test('Explorer V2 (A05, A12): L1 Edge event resolution (0/1/N/partial/error) and L3 error isolation from L1', async ({ page }) => {
  await page.route('**/api/bots', r => r.fulfill({ json: ['a'] }));
  await page.route('**/api/bots/options', r => r.fulfill({ status: 503, json: {} }));

  const subA = { subjectId: 'a1', canonicalName: 'Alpha', type: 'system', wikiPageId: 'wiki_a', sectionKey: 'a1', visibility: 'bot_private' };
  const subB = { subjectId: 'b1', canonicalName: 'Beta', type: 'system', wikiPageId: 'wiki_b', sectionKey: 'b1', visibility: 'bot_private' };
  const mkEdge = (edgeId: string, label: string) => ({
    edgeId, visibility: 'bot_private', eventId: 'ev1', fromSubjectId: 'a1', toSubjectId: 'b1',
    fromSubject: subA, toSubject: subB, relation: 'rel', relationLabel: label, relationType: 'action',
    description: `Narrative for ${label}`, factKind: 'event',
    time: { occurredFrom: '2026-11-03T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' },
    recordedAt: '2026-11-03T09:00:00.000Z', certainty: 'reported', status: 'active', attribution: 'user_stated',
    semanticHash: 'a'.repeat(64), view: 'event',
    evidence: [], evidenceStart: 0, evidenceTotal: 0, provenance: [], provenanceTotal: 0, changes: [],
  });

  const eZero = mkEdge('edge_zero', 'ZeroEvents');
  const eOne = mkEdge('edge_one', 'OneEvent');
  const eMany = mkEdge('edge_many', 'ManyEvents');
  const ePartial = mkEdge('edge_partial', 'PartialEvents');
  const eErr = mkEdge('edge_err', 'ErrorEvents');
  const allEdges = [eZero, eOne, eMany, ePartial, eErr];

  const wikiA = { id: 'bot_private:wiki_a', pageId: 'wiki_a', title: 'Wiki A', visibility: 'bot_private', type: 'entity', verification: 'verified' };
  const wikiB = { id: 'bot_private:wiki_b', pageId: 'wiki_b', title: 'Wiki B', visibility: 'bot_private', type: 'entity', verification: 'verified' };
  const ev1 = { eventId: 'ev1', visibility: 'bot_private', title: 'Single Event', summary: 'One event', time: { occurredFrom: '2026-11-03T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' } };
  const ev2 = { eventId: 'ev2', visibility: 'bot_private', title: 'Second Event', summary: 'Two event', time: { occurredFrom: '2026-11-04T08:00:00.000Z', timePrecision: 'day', confidence: 'certain' } };

  await page.route('**/api/graph/**', async route => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p.endsWith('/network')) {
      await route.fulfill({ json: { nodes: [wikiA, wikiB], edges: [], subjects: [subA, subB], factEdges: allEdges, nextCursor: null, truncated: false } });
    } else if (p.endsWith('/pages')) {
      await route.fulfill({ json: { pages: [wikiA, wikiB], nextCursor: null, partial: false } });
    } else if (p.includes('/pages/bot_private/wiki_b')) {
      // Simulate local L3/L2 failure on Wiki B while L1 remains healthy (A12)
      await route.fulfill({ status: 503, json: { status: 'unavailable' } });
    } else if (p.endsWith('/facts')) {
      const eventId = url.searchParams.get('eventId');
      const edgeId = url.searchParams.get('edgeId');
      const pageId = url.searchParams.get('pageId');
      if (pageId === 'wiki_b') {
        await route.fulfill({ status: 503, json: { status: 'unavailable' } });
      } else if (eventId === 'ev1') {
        await route.fulfill({ json: { subjects: [subA, subB], edges: [eOne], nextCursor: null, partial: false } });
      } else if (edgeId) {
        await route.fulfill({ json: { subjects: [subA, subB], edges: allEdges.filter(e => e.edgeId === edgeId), nextCursor: null, partial: false } });
      } else {
        await route.fulfill({ json: { subjects: [subA, subB], edges: allEdges, nextCursor: null, partial: false } });
      }
    } else if (p.endsWith('/events')) {
      const edgeId = url.searchParams.get('edgeId');
      if (url.searchParams.get('eventId')) await route.fulfill({ json: { events: [ev1, ev2].filter(e => e.eventId === url.searchParams.get('eventId')), nextCursor: null, partial: false } });
      else if (edgeId === 'edge_zero') await route.fulfill({ json: { events: [], nextCursor: null, partial: false } });
      else if (edgeId === 'edge_one') await route.fulfill({ json: { events: [ev1], nextCursor: null, partial: false } });
      else if (edgeId === 'edge_many') await route.fulfill({ json: { events: [ev1, ev2], nextCursor: null, partial: false } });
      else if (edgeId === 'edge_partial') await route.fulfill({ json: { events: [ev1], nextCursor: 'more', partial: true } });
      else if (edgeId === 'edge_err') await route.fulfill({ status: 503, json: { status: 'unavailable' } });
      else await route.fulfill({ json: { events: [], nextCursor: null, partial: false } });
    } else if (p.endsWith('/sources')) {
      await route.fulfill({ json: { sources: [], nextCursor: null, partial: false } });
    } else if (p.endsWith('/stats')) {
      await route.fulfill({ json: { pages: 2, edges: 0, private: 2, shared: 0, partial: false } });
    } else {
      await route.fulfill({ status: 503, json: { status: 'unavailable' } });
    }
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Graph Memory', exact: true }).click();
  const l1Graph = page.getByRole('region', { name: 'Knowledge graph', exact: true });
  const timeline = page.getByRole('region', { name: 'Fact timeline', exact: true });
  const detail = page.getByRole('region', { name: 'Memory detail', exact: true });
  const focusGraph = page.getByRole('region', { name: 'Focus graph', exact: true });

  // 0 events -> stays Edge Focus
  await timeline.getByRole('button', { name: /ZeroEvents/ }).click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'edge');
  await expect(focusGraph).toContainText('無相關事件');

  // 1 event (complete) -> auto-switches L3 to Event Focus while L2 stays Edge Detail & highlights the Edge
  await timeline.getByRole('button', { name: /OneEvent/ }).click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'event');
  await expect(detail.getByRole('article', { name: 'Fact Edge Detail' })).toContainText('Narrative for OneEvent');
  await expect(focusGraph.locator('[data-edge-id="edge_one"]')).toHaveAttribute('data-selected', 'true');

  // >1 events -> stays Edge Focus
  await timeline.getByRole('button', { name: /ManyEvents/ }).click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'edge');
  await expect(focusGraph).toContainText('關聯 2 個事件');

  // partial / has cursor -> does NOT infer 1, stays Edge Focus
  await timeline.getByRole('button', { name: /PartialEvents/ }).click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'edge');
  await expect(focusGraph).toContainText('部分結果');

  // error -> stays Edge Focus
  await timeline.getByRole('button', { name: /ErrorEvents/ }).click();
  await expect(focusGraph).toHaveAttribute('data-focus-kind', 'edge');
  await expect(focusGraph).toContainText('查詢失敗');

  // A12: Local L3/L2 failure on Wiki B does NOT break L1 Knowledge Graph
  await l1Graph.locator('.memory-graph-node[data-wiki-key="bot_private:wiki_b"]').dispatchEvent('click');
  await expect(focusGraph.getByRole('alert')).toContainText('無法載入記憶');
  await expect(l1Graph.locator('.memory-graph .memory-graph-node')).toHaveCount(2);
});
