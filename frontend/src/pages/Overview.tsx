import { useMemo, useState } from 'react';
import type { DragEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useDialogs } from '../App';
import { allTags, formatValue, METRICS, ServerStatus, serverWarningThresholds, warnLevel } from '../api';
import { EmptyState, Segmented, StatusChip, TagFilter, TagList } from '../components/Common';
import { RefreshInterval } from '../components/RefreshInterval';
import { useLive } from '../live';

const CARD_ORDER_STORAGE_KEY = 'overview-card-order';
type CardOrder = Record<string, string[]>;

function serverLevel(status: ServerStatus, levels: ReturnType<typeof warnLevel>[]): Exclude<ServerStatus, 'ok'> | ReturnType<typeof warnLevel> {
  if (status !== 'ok') return status;
  if (levels.includes('critical')) return 'critical';
  return levels.includes('warn') ? 'warn' : 'normal';
}

export default function Overview() {
  const live = useLive();
  const { openServer, openImport } = useDialogs();
  const [params, setParams] = useSearchParams();
  const [cardOrder, setCardOrder] = useState<CardOrder>(() => {
    try {
      return JSON.parse(localStorage.getItem(CARD_ORDER_STORAGE_KEY) ?? '{}') ?? {};
    } catch {
      return {};
    }
  });
  const [draggedCard, setDraggedCard] = useState<{ tag: string; id: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const view = params.get('view') === 'problem' ? 'problem' : 'all';
  const tags = allTags(live.servers);
  const tag = params.get('tag');
  const activeTag = tag && tags.includes(tag) ? tag : null;

  const setFilter = (name: 'view' | 'tag', value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next);
  };

  const cards = useMemo(() => live.servers.map((server) => {
    const thresholds = serverWarningThresholds(live.settings, server.id);
    const metrics = METRICS.map((metric) => {
      const value = server.latest?.[metric.key];
      return {
        ...metric,
        value,
        level: server.status === 'ok' ? warnLevel(metric, value, thresholds) : 'normal' as const,
      };
    });
    return { server, metrics, level: serverLevel(server.status, metrics.map((metric) => metric.level)) };
  }), [live.servers, live.settings]);

  if (live.loaded && live.servers.length === 0) {
    return (
      <div className="page">
        <h1>전체 현황</h1>
        <EmptyState title="등록된 서버가 없습니다">
          <p>SSH로 접속할 리눅스 서버를 등록하면 바로 수집을 시작합니다.</p>
          <div className="row">
            <button className="button primary" onClick={() => openServer()}>+ 서버 등록</button>
            <button className="button ghost" onClick={openImport}>.rmon 파일 가져오기</button>
          </div>
        </EmptyState>
      </div>
    );
  }

  const counts = { normal: 0, warn: 0, error: 0, disabled: 0, connecting: 0 };
  for (const { level } of cards) counts[level === 'critical' ? 'warn' : level]++;
  const byTag = cards.filter(({ server }) => !activeTag || server.tags.includes(activeTag));
  const problemOrder = { error: 0, critical: 1, warn: 2 };
  const problems = byTag
    .flatMap((card) => {
      const { level } = card;
      return level === 'error' || level === 'critical' || level === 'warn' ? [{ card, rank: problemOrder[level] }] : [];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ card }) => card);
  const shown = view === 'problem' ? problems : byTag;
  const groupTags = activeTag ? [activeTag] : [...tags, null];
  const groups = new Map<string | null, typeof shown>(groupTags.map((tag) => [tag, []]));
  for (const card of shown) {
    const cardTags = card.server.tags;
    for (const tag of cardTags.length ? cardTags : [null]) {
      groups.get(tag)?.push(card);
    }
  }
  for (const [tag, groupCards] of groups) {
    if (tag === null) continue;
    const savedOrder = cardOrder[`tag:${tag}`];
    if (!Array.isArray(savedOrder)) continue;
    const ranks = new Map(savedOrder.map((id, index) => [id, index]));
    groupCards.sort((a, b) =>
      (ranks.get(a.server.id) ?? savedOrder.length) - (ranks.get(b.server.id) ?? savedOrder.length));
  }

  const canDrop = (tag: string | null, id: string) =>
    draggedCard !== null && draggedCard.tag === tag && draggedCard.id !== id;

  const clearDrag = () => {
    setDraggedCard(null);
    setDropTarget(null);
  };

  const dropCard = (event: DragEvent<HTMLAnchorElement>, tag: string | null, id: string, visibleIds: string[]) => {
    if (!draggedCard || tag === null || !canDrop(tag, id)) return;
    event.preventDefault();
    clearDrag();

    const sourceIndex = visibleIds.indexOf(draggedCard.id);
    if (sourceIndex < 0) return;
    const reordered = [...visibleIds];
    reordered.splice(sourceIndex, 1);
    reordered.splice(visibleIds.indexOf(id), 0, draggedCard.id);

    const key = `tag:${tag}`;
    const groupIds = new Set(cards.filter(({ server }) => server.tags.includes(tag)).map(({ server }) => server.id));
    const savedOrder = Array.isArray(cardOrder[key]) ? cardOrder[key] : [];
    const completeOrder = [...new Set([...savedOrder, ...groupIds])].filter((id) => groupIds.has(id));
    const visible = new Set(visibleIds);
    let index = 0;
    const next = { ...cardOrder, [key]: completeOrder.map((id) => visible.has(id) ? reordered[index++] : id) };
    setCardOrder(next);
    try {
      localStorage.setItem(CARD_ORDER_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* 저장할 수 없으면 현재 화면에서만 순서를 유지한다. */
    }
  };

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>전체 현황</h1>
          <RefreshInterval />
        </div>
        <div className="summary">
          <span className="hint">전체 서버 {cards.length}대</span>
          <span className="summary-item ok">정상 {counts.normal}</span>
          <span className="summary-item warn">경고 {counts.warn}</span>
          <span className="summary-item error">오류 {counts.error}</span>
          {counts.connecting > 0 && <span className="summary-item muted">연결 중 {counts.connecting}</span>}
          {counts.disabled > 0 && <span className="summary-item muted">꺼짐 {counts.disabled}</span>}
        </div>
      </div>
      <div className="toolbar">
        <div className="row overview-filters">
          <Segmented
            options={[
              { value: 'all', label: '전체' },
              { value: 'problem', label: `문제 있는 서버 (${problems.length})` },
            ]}
            value={view}
            onChange={(value) => setFilter('view', value === 'problem' ? value : null)}
          />
          {tags.length > 0 && (
            <div className="row">
              <span className="hint">카드 태그 필터</span>
              <TagFilter tags={tags} colors={live.settings?.tagColors} value={activeTag}
                onChange={(value) => setFilter('tag', value)} />
            </div>
          )}
          <span className="hint" role="status">{shown.length}대 표시</span>
        </div>
      </div>
      {!live.loaded && <EmptyState title="서버 목록을 불러오는 중…" />}
      {live.loaded && shown.length === 0 && (
        <EmptyState title={activeTag ? `#${activeTag} 그룹에 문제 있는 서버가 없습니다` : '문제 있는 서버가 없습니다'}>
          {activeTag && <button className="button ghost" onClick={() => setFilter('tag', null)}>태그 필터 해제</button>}
        </EmptyState>
      )}
      {[...groups].map(([tag, groupCards]) => groupCards.length > 0 && (
        <section key={tag === null ? 'untagged' : `tag:${tag}`} className="overview-group">
          <h2 className="overview-group-title">
            {tag === null ? '분류 없음' : <TagList tags={[tag]} colors={live.settings?.tagColors} />}
          </h2>
          <div className="card-grid">
            {groupCards.map(({ server, metrics, level }) => {
              const draggable = tag !== null && groupCards.length > 1;
              const warnings = metrics
                .filter((metric) => metric.level !== 'normal')
                .map((metric) => `${metric.label} ${metric.level === 'critical' ? '위험' : '경고'}`);
              return (
                <Link key={server.id} to={`/servers/${server.id}`}
                  className={`server-card level-${level}${draggedCard?.tag === tag && draggedCard?.id === server.id
                    ? ' dragging' : canDrop(tag, server.id) && dropTarget === server.id ? ' drop-target' : ''}`}
                  draggable={draggable}
                  onDragStart={(event) => {
                    if (tag === null || !draggable) return;
                    event.dataTransfer.clearData();
                    event.dataTransfer.setData('application/x-resource-monitor-card', server.id);
                    event.dataTransfer.effectAllowed = 'move';
                    setDraggedCard({ tag, id: server.id });
                  }}
                  onDragOver={(event) => {
                    if (!canDrop(tag, server.id)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    if (dropTarget !== server.id) setDropTarget(server.id);
                  }}
                  onDragLeave={(event) => {
                    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                    setDropTarget((current) => current === server.id && draggedCard?.tag === tag ? null : current);
                  }}
                  onDrop={(event) => dropCard(event, tag, server.id, groupCards.map(({ server }) => server.id))}
                  onDragEnd={clearDrag}>
                  <div className="card-head">
                    <div>
                      <div className="card-title">{server.name}</div>
                      <div className="card-sub">
                        {server.host}{server.port !== 22 ? `:${server.port}` : ''}
                      </div>
                    </div>
                    {warnings.length > 0
                      ? <span className={`chip card-alert card-alert-${level}`}>{warnings.join(' · ')}</span>
                      : <StatusChip status={server.status} />}
                  </div>
                  {server.error && <div className="card-error">{server.error}</div>}
                  <div className="metric-row">
                    {metrics.map(({ key, label, value, unit, max, level }) => (
                      <div key={key} className={`metric level-${level}`}>
                        <span className="metric-label">{label}</span>
                        <span className="metric-value">{server.status === 'disabled' ? '–' : formatValue(value, unit)}</span>
                        {max && value != null && server.status !== 'disabled' && (
                          <span className="bar" aria-hidden="true">
                            <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </Link>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
