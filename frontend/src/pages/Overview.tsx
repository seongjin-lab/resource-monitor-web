import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useDialogs } from '../App';
import { allTags, formatValue, METRICS, ServerStatus, serverWarningThresholds, warnLevel } from '../api';
import { EmptyState, Segmented, StatusChip, TagFilter, TagList } from '../components/Common';
import { RefreshInterval } from '../components/RefreshInterval';
import { useLive } from '../live';

const LAYOUT_KEY = 'overview-card-layout';
type Layouts = Record<string, { columns: number; slots: (string | null)[] }>;

function serverLevel(status: ServerStatus, levels: ReturnType<typeof warnLevel>[]): Exclude<ServerStatus, 'ok'> | ReturnType<typeof warnLevel> {
  if (status !== 'ok') return status;
  if (levels.includes('critical')) return 'critical';
  return levels.includes('warn') ? 'warn' : 'normal';
}

export default function Overview() {
  const live = useLive();
  const { openServer, openImport } = useDialogs();
  const [params, setParams] = useSearchParams();
  const [layouts, setLayouts] = useState<Layouts>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(LAYOUT_KEY) ?? '{}') ?? {};
    } catch {
      return {};
    }
  });
  const [cardOrder] = useState<Record<string, string[]>>(() => {
    try {
      return JSON.parse(localStorage.getItem('overview-card-order') ?? '{}') ?? {};
    } catch {
      return {};
    }
  });
  const [draggedCard, setDraggedCard] = useState<{ group: string; id: string; columns: number } | null>(null);
  const [dropTarget, setDropTarget] = useState<number | null>(null);
  const view = params.get('view') === 'problem' ? 'problem' : 'all';
  const enabledGroups = new Set<string | null>();
  for (const server of live.servers) {
    if (!server.enabled) continue;
    for (const tag of server.tags.length ? server.tags : [null]) enabledGroups.add(tag);
  }
  const orderedGroups = [...allTags(live.servers), null].sort((a, b) =>
    Number(enabledGroups.has(b)) - Number(enabledGroups.has(a)));
  const tags = orderedGroups.filter((tag) => tag !== null);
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
  const groupTags = activeTag ? [activeTag] : orderedGroups;
  const groups = new Map<string | null, typeof shown>(groupTags.map((tag) => [tag, []]));
  for (const card of shown) {
    const cardTags = card.server.tags;
    for (const tag of cardTags.length ? cardTags : [null]) {
      groups.get(tag)?.push(card);
    }
  }
  const saveLayouts = (next: Layouts) => {
    setLayouts(next);
    try {
      sessionStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
    } catch {
      /* 저장할 수 없으면 현재 화면에서만 순서를 유지한다. */
    }
  };

  const clearDrag = () => {
    setDraggedCard(null);
    setDropTarget(null);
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
        {view === 'all' && (
          <div className="row">
            <span className="hint">카드를 끌어 빈칸으로 옮기거나 다른 카드와 자리를 바꿀 수 있습니다.</span>
            {Object.keys(layouts).length > 0 && (
              <button className="button ghost" onClick={() => saveLayouts({})}>이 탭의 전체 배치 초기화</button>
            )}
          </div>
        )}
      </div>
      {!live.loaded && <EmptyState title="서버 목록을 불러오는 중…" />}
      {live.loaded && shown.length === 0 && (
        <EmptyState title={activeTag ? `#${activeTag} 그룹에 문제 있는 서버가 없습니다` : '문제 있는 서버가 없습니다'}>
          {activeTag && <button className="button ghost" onClick={() => setFilter('tag', null)}>태그 필터 해제</button>}
        </EmptyState>
      )}
      {[...groups].map(([tag, groupCards]) => {
        if (!groupCards.length) return null;
        const group = tag === null ? 'untagged' : `tag:${tag}`;
        const layout = layouts[group];
        const drag = draggedCard?.group === group ? draggedCard : null;
        const columns = view === 'all' ? drag?.columns ?? layout?.columns : undefined;
        const remaining = new Map(groupCards.map((card) => [card.server.id, card]));
        const order = layout?.slots ?? (Array.isArray(cardOrder[group]) ? cardOrder[group] : []);
        const slots = order.map((id) => {
          if (id === null) return null;
          const card = remaining.get(id);
          remaining.delete(id);
          return card ?? null;
        });
        slots.push(...remaining.values());
        while (slots.length && !slots[slots.length - 1]) slots.pop();
        const visible = layout && view === 'all' ? slots : slots.filter(Boolean);
        if (drag) {
          const size = (Math.ceil(visible.length / drag.columns) + 1) * drag.columns;
          while (visible.length < size) visible.push(null);
        }
        return (
          <section key={group} className="overview-group">
            <h2 className="overview-group-title">
              {tag === null ? '분류 없음' : <TagList tags={[tag]} colors={live.settings?.tagColors} />}
              {view === 'all' && (
                <select aria-label={`${tag ?? '분류 없음'} 열 수`} value={layout?.columns ?? ''}
                  onChange={(event) => {
                    const count = Number(event.target.value);
                    const next = { ...layouts };
                    if (count) next[group] = { columns: count, slots: visible.map((card) => card?.server.id ?? null) };
                    else delete next[group];
                    saveLayouts(next);
                  }}>
                  <option value="">자동 배치</option>
                  {Array.from({ length: Math.max(groupCards.length, layout?.columns ?? 0) }, (_, i) => (
                    <option key={i} value={i + 1}>{i + 1}열</option>
                  ))}
                </select>
              )}
            </h2>
            <div className={`card-grid${columns ? ' fixed-grid' : ''}`}
              style={columns ? { gridTemplateColumns: `repeat(${columns}, minmax(330px, 1fr))` } : undefined}>
              {visible.map((card, index) => {
                const target = drag && dropTarget === index ? ' drop-target' : '';
                const handlers = {
                  onDragOver: (event: React.DragEvent) => {
                    if (!drag) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    setDropTarget(index);
                  },
                  onDragLeave: (event: React.DragEvent) => {
                    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                    setDropTarget((current) => current === index ? null : current);
                  },
                  onDrop: (event: React.DragEvent) => {
                    if (!drag) return;
                    event.preventDefault();
                    clearDrag();
                    const ids = visible.map((item) => item?.server.id ?? null);
                    const source = ids.indexOf(drag.id);
                    if (source < 0 || source === index) return;
                    [ids[source], ids[index]] = [ids[index], ids[source]];
                    while (ids.length && !ids[ids.length - 1]) ids.pop();
                    saveLayouts({ ...layouts, [group]: { columns: drag.columns, slots: ids } });
                  },
                };
                if (!card) return (
                  <div key={`empty:${index}`} className={`card-slot${target}`} {...handlers}>
                    {drag && '여기에 놓기'}
                  </div>
                );
                const { server, metrics, level } = card;
                const warnings = metrics
                  .filter((metric) => metric.level !== 'normal')
                  .map((metric) => `${metric.label} ${metric.level === 'critical' ? '위험' : '경고'}`);
                return (
                  <Link key={server.id} to={`/servers/${server.id}`}
                    className={`server-card level-${level}${drag?.id === server.id ? ' dragging' : target}`}
                    draggable={view === 'all'}
                    {...handlers}
                    onDragStart={(event) => {
                      const grid = event.currentTarget.parentElement!;
                      const count = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
                      event.dataTransfer.setData('application/x-resource-monitor-card', server.id);
                      event.dataTransfer.effectAllowed = 'move';
                      setDraggedCard({ group, id: server.id, columns: count });
                    }}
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
        );
      })}
    </div>
  );
}
