import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, MutableRefObject, PointerEvent } from 'react';
import type { Finding } from '@system-atlas/schema';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { layout } from '../map/layout.ts';
import type { Orientation, Placed } from '../map/layout.ts';
import { edgeKey, EMPTY_NODE_INDEX } from '../map/model.ts';
import type { MapModel } from '../map/model.ts';
import { neighbor } from '../map/nav.ts';
import type { Dir } from '../map/nav.ts';
import { fit, panBy, reveal, revealAroundCard, zoomAt } from '../map/viewport.ts';
import type { View } from '../map/viewport.ts';
import { saveOrientation } from '../state/store.ts';
import type { AppState, Store } from '../state/store.ts';
import { FlowPicker, FlowSteps } from './FlowPicker.tsx';
import { Legend } from './Legend.tsx';
import { MapControls } from './MapControls.tsx';
import type { Chip } from './MapEdges.tsx';
import { MapEdges } from './MapEdges.tsx';
import { HealthIcon, KindIcon, MapNode } from './MapNode.tsx';
import type { HealthState } from './MapNode.tsx';
import { NodePanel } from './NodePanel.tsx';
import { NARROW } from './insets.ts';
import { Safe, mark } from './Safe.tsx';

/** above this many nodes the map is not drawn (size guard, behaviour 9) */
export const MAX_NODES = 400;
const WIDE = 720; // auto = horizontal when the map container is at least this wide
const FIT_PAD = 16;
/** extra room on both sides when the map is fitted on a wide area: with FIT_PAD it clears the 40 px edge tabs */
const EDGE_ROOM = 28;
const HINT_K = 0.4; // fit below this: say the map is bigger than the screen
const PAN_KEY = 40;
const ZOOM_STEP = 1.25;
const DRAG_PX = 4;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const tierName = (lang: Lang, tier: number): string => (Number.isInteger(tier) && tier >= 0 && tier <= 5 ? t(lang, `map.tier.${tier}`) : t(lang, 'map.tier.other', [tier]));
const ARROWS: Record<string, Dir> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

export interface Insets {
  left: number;
  right: number;
}
const NO_INSETS: Insets = { left: 0, right: 0 };

interface Pin {
  count: number;
  rec: boolean;
  first: Finding;
}

/**
 * The system map: nodes by tier from `GET /api/graph`, health colours from the recording (grey = read from code only), open findings pinned on their node,
 * a flow picker, a detail panel, pan/zoom/fit and a real keyboard path. Nodes are real buttons on a transformed stage, the edges one SVG layer under them.
 */
export function AtlasMap(props: {
  lang: Lang;
  state: AppState;
  store: Store;
  model: MapModel | null;
  local: Storage;
  focusNode: MutableRefObject<((id: string) => void) | null>;
  /** the one room calculation (`ui/insets.ts`): how much of the stage's left / right edge the open panels cover right now. Asked when `fit` and `reveal` run. */
  getInsets?: () => Insets;
  /** below 720 px, with a panel open, the map behind it cannot be reached (no Tab stop, no pointer) */
  inert?: boolean;
  workspaceVisible?: boolean;
  insets: Insets;
  viewportWidth: number;
  mapView: 'map' | 'list';
  onChangeView(view: 'map' | 'list'): void;
  toggleTools: MutableRefObject<(() => void) | null>;
}) {
  const { lang, state, store, model, local, mapView, workspaceVisible = true } = props;
  const { graph, recording, findings } = state;
  const selectedNode = state.selectedNode ?? null;
  const selectedFlow = state.selectedFlow ?? null;
  const orientation = state.orientation ?? 'auto';
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsToggle = useRef<HTMLButtonElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const floatRef = useRef<HTMLDivElement>(null);
  const closeDetails = useRef<HTMLButtonElement>(null);
  const focusDetails = useRef(false);
  const nodeEls = useRef(new Map<string, HTMLButtonElement>());
  const [wide, setWide] = useState<boolean | null>(null);
  const [mapHeight, setMapHeight] = useState(0);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [said, setSaid] = useState('');
  const [fitK, setFitK] = useState(1);
  const viewRef = useRef(view);
  viewRef.current = view;
  const insetsRef = useRef(props.getInsets);
  insetsRef.current = props.getInsets;
  /** the stage minus the part an open panel covers: `fit` and `reveal` work in this box (the layout of the map itself is untouched) */
  const visibleBox = (): { box: { w: number; h: number }; left: number } => {
    const st = stageRef.current;
    const w = st?.clientWidth ?? 0;
    const h = st?.clientHeight ?? 0;
    const i = insetsRef.current?.() ?? NO_INSETS;
    const left = Math.max(0, i.left);
    return { box: { w: Math.max(1, w - left - Math.max(0, i.right)), h }, left };
  };
  const fitView = (content: { w: number; h: number }, orientation: Orientation): View => {
    const { box, left } = visibleBox();
    const side = (stageRef.current?.clientWidth ?? 0) >= NARROW ? Math.min(EDGE_ROOM, box.w / 4) : 0;
    const v = fit({ w: box.w - 2 * side, h: box.h }, content, FIT_PAD, orientation);
    return { ...v, x: v.x + left + side };
  };
  const selectedRef = useRef(selectedNode);
  selectedRef.current = selectedNode;

  // ---- what to draw
  const gdata = graph.data?.graph ?? null;
  const used: Orientation | null = orientation !== 'auto' ? orientation : wide === null ? null : wide ? 'horizontal' : 'vertical';
  const slot: 'loading' | 'error' | 'empty' | 'toobig' | 'ready' =
    graph.status === 'error' ? 'error' : gdata === null || model === null ? 'loading' : model.nodes.length === 0 ? 'empty' : model.nodes.length > MAX_NODES ? 'toobig' : 'ready';

  // layout runs once per (structure, orientation): the cache is by `model.key`, so health, selection, zoom and flow changes never relayout
  const layouts = useRef(0);
  const cache = useRef<{ key: string; o: Orientation; placed: Placed } | null>(null);
  let placed: Placed | null = null;
  if (mapView === 'map' && slot === 'ready' && model !== null && used !== null) {
    const c = cache.current;
    if (c !== null && c.key === model.key && c.o === used) placed = c.placed;
    else {
      placed = layout(model, used);
      cache.current = { key: model.key, o: used, placed };
      layouts.current++;
    }
  }
  const usedRef = useRef(used);
  usedRef.current = used;
  const placedRef = useRef(placed);
  placedRef.current = placed;
  // the edges of the selected flow get their label chips only now (lazy); the boxes are the same, so this is not a relayout (no refit, no count)
  const flowId = selectedFlow !== null && (graph.data?.graph.flows.some((f) => f.id === selectedFlow) ?? false) ? selectedFlow : null;
  const drawn = useMemo(() => (placed === null || model === null || used === null || flowId === null ? placed : { ...placed, ...layout(model, used, flowId), boxes: placed.boxes }), [placed, model, used, flowId]);

  const nodeById = model?.byId ?? EMPTY_NODE_INDEX;
  const health = useMemo(() => {
    const m = new Map<string, { status: HealthState; hits: number; p95: number | null }>();
    for (const h of recording.data?.recording.health ?? []) if (nodeById.has(h.nodeId) && !m.has(h.nodeId)) m.set(h.nodeId, { status: h.status, hits: h.hits, p95: h.p95Ms ?? null });
    return m;
  }, [recording.data, nodeById]);
  const pins = useMemo(() => {
    const m = new Map<string, Pin>();
    for (const f of findings.data?.findings ?? []) {
      if (f.ignored || !nodeById.has(f.nodeId)) continue;
      const p = m.get(f.nodeId);
      if (p === undefined) m.set(f.nodeId, { count: 1, rec: f.source === 'rec', first: f });
      else {
        p.count++;
        if (f.source === 'rec' && !p.rec) {
          p.rec = true;
          p.first = f; // the badge leads to the strongest finding (seen at runtime) first
        }
      }
    }
    return m;
  }, [findings.data, nodeById]);
  const flow = useMemo(() => (selectedFlow === null ? null : (gdata?.flows.find((f) => f.id === selectedFlow) ?? null)), [gdata, selectedFlow]);
  const inFlow = useMemo(() => {
    const s = new Set<string>();
    for (const st of flow?.steps ?? []) {
      s.add(st.from);
      s.add(st.to);
    }
    return s;
  }, [flow]);
  const flowsOf = useMemo(() => new Map((model?.edges ?? []).map((e) => [e.key, e.flowIds])), [model]);
  const nodesRef = useRef(nodeById);
  nodesRef.current = nodeById;
  const chips = useMemo(() => {
    const out: Chip[] = [];
    if (flow === null || placed === null) return out;
    const byKey = new Map(drawn?.edges.map((e) => [e.key, e]));
    const seen = new Set<string>();
    flow.steps.forEach((s, i) => {
      if (s.response === true || s.from === s.to || !nodeById.has(s.from) || !nodeById.has(s.to)) return;
      const key = edgeKey(s.from, s.to);
      const pe = byKey.get(key);
      if (pe === undefined || seen.has(key)) return;
      seen.add(key);
      out.push({ n: i + 1, label: s.label, x: pe.labelAt[0], y: pe.labelAt[1] });
    });
    return out;
  }, [flow, drawn, nodeById]);
  // edges that touch the selected node are strong, the others faint (A-M4.3b-19)
  const touching = useMemo(() => {
    if (selectedNode === null) return null;
    const s = new Set<string>();
    for (const e of model?.edges ?? []) if (e.from === selectedNode || e.to === selectedNode) s.add(e.key);
    return s;
  }, [model, selectedNode]);

  // ---- measuring: the map container decides the orientation (one frame of debounce); crossing 720 px is the only thing that matters
  useLayoutEffect(() => {
    const el = sectionRef.current;
    if (el === null) return undefined;
    const measure = (): void => {
      const width = el.clientWidth;
      if (width > 0) setWide(width >= WIDE);
    };
    measure();
    let raf = 0;
    const ro = new ResizeObserver(([entry]) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        measure();
        if (entry !== undefined && entry.contentRect.width > 0) setMapHeight(entry.contentRect.height);
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);

  // a new layout (first draw, changed structure, other orientation) refits; the same layout keeps the view
  const fittedLayout = useRef<Placed | null>(null);
  useLayoutEffect(() => {
    if (placed === null) fittedLayout.current = null;
    if (!workspaceVisible || placed === null || placed === fittedLayout.current || stageRef.current === null) return;
    const v = fitView({ w: placed.width, h: placed.height }, used ?? 'horizontal');
    fittedLayout.current = placed;
    setView(v);
    setFitK(v.k);
  }, [placed, workspaceVisible]);

  const automaticLayout = orientation === 'auto' ? placed : null;
  // Keep the selection clear of the floating detail card when it opens or the panels/viewport change its position.
  useLayoutEffect(() => {
    if (selectedNode === null) return;
    const b = placedRef.current?.boxes.get(selectedNode);
    const st = stageRef.current;
    const card = floatRef.current;
    if (b === undefined || st === null || st.clientWidth === 0 || card === null) return;
    const s = st.getBoundingClientRect();
    const c = card.getBoundingClientRect();
    const { box, left } = visibleBox();
    const cardLeft = c.left - s.left - left;
    const cardRight = c.right - s.left - left;
    const cardTop = c.top - s.top;
    setView((cur) => {
      const visible = { ...cur, x: cur.x - left };
      const width = b.w * cur.k;
      const nodeLeft = b.x * cur.k + visible.x;
      const nodeTop = b.y * cur.k + visible.y;
      const outside = nodeLeft < 0 || nodeLeft + width > box.w || nodeTop < 0 || nodeTop + b.h * cur.k > box.h;
      const framed = outside ? revealAroundCard(visible, b, box, { left: 0, right: box.w, top: box.h }, FIT_PAD) : visible;
      const framedLeft = b.x * framed.k + framed.x;
      const framedBottom = (b.y + b.h) * framed.k + framed.y;
      const underCard = framedLeft + b.w * framed.k > cardLeft && framedLeft < cardRight && framedBottom > cardTop;
      const next = underCard ? revealAroundCard(framed, b, box, { left: cardLeft, right: cardRight, top: cardTop }, FIT_PAD) : framed;
      const x = next.x + left;
      return x === cur.x && next.y === cur.y && next.k === cur.k ? cur : { ...next, x };
    });
  }, [selectedNode, props.insets.left, props.insets.right, props.viewportWidth, mapHeight, mapView, automaticLayout]);

  // the focused node vanished in a refetch: the focus goes to the stage (never <body>) and the status line says so (A-M4.3b-15)
  useLayoutEffect(() => {
    const lf = lastFocus.current;
    if (lf === null || model === null || nodeById.has(lf.id)) return;
    lastFocus.current = null;
    const a = document.activeElement;
    if (a === null || a === document.body) stageRef.current?.focus({ preventScroll: true });
    setSaid(t(lang, 'map.status.nodeGone', [mark(lf.title)]));
  }, [nodeById, model, lang]);
  const onSectionBlur = (e: FocusEvent<HTMLElement>): void => {
    // focus moved on (or to nothing while the node is still there): forget it. A node that was removed under the focus is NOT forgotten here.
    if (e.relatedTarget !== null || e.target.isConnected) lastFocus.current = null;
  };

  // ---- status line: what changed, in words (a node or flow that vanished after a refetch says so)
  const seenSel = useRef<{ node: { id: string; title: string } | null; flow: { id: string; name: string } | null }>({ node: null, flow: null });
  useEffect(() => {
    const prev = seenSel.current;
    let msg: string | null = null;
    const node = selectedNode === null ? null : (nodeById.get(selectedNode) ?? null);
    if ((prev.node?.id ?? null) !== selectedNode) {
      if (node !== null) msg = t(lang, 'map.status.node', [mark(node.title)]);
      else if (prev.node !== null) msg = nodeById.has(prev.node.id) || model === null ? t(lang, 'map.status.cleared') : t(lang, 'map.status.nodeGone', [mark(prev.node.title)]);
    }
    if ((prev.flow?.id ?? null) !== selectedFlow) {
      if (flow !== null) msg = t(lang, 'map.status.flow', [mark(flow.name)]);
      else if (prev.flow !== null) msg = (gdata?.flows.some((f) => f.id === prev.flow?.id) ?? true) ? t(lang, 'map.status.flowAll') : t(lang, 'map.status.flowGone', [mark(prev.flow.name)]);
    }
    seenSel.current = { node: node === null ? null : { id: node.id, title: node.title }, flow: flow === null ? null : { id: flow.id, name: flow.name } };
    if (msg !== null) setSaid(msg);
  }, [selectedNode, selectedFlow, nodeById, flow, gdata, model, lang]);

  // ---- pan and zoom (hand-written, D-M3 A)
  const size = (): { w: number; h: number } => ({ w: stageRef.current?.clientWidth ?? 0, h: stageRef.current?.clientHeight ?? 0 });
  const zoomBy = useCallback((f: number): void => {
    const { w, h } = size();
    setView((v) => zoomAt(v, f, w / 2, h / 2));
  }, []);
  const refit = useCallback((): void => {
    const p = placedRef.current;
    if (p === null) return;
    const v = fitView({ w: p.width, h: p.height }, usedRef.current ?? 'horizontal');
    setView(v);
    setFitK(v.k);
  }, []);
  const drag = useRef<{ id: number; sx: number; sy: number; v: View; on: boolean } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, v: viewRef.current, on: false };
    try {
      e.currentTarget.setPointerCapture(e.pointerId); // the release is always seen, even outside the stage
    } catch {
      // a pointer that is already gone: nothing to capture
    }
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (d === null || d.id !== e.pointerId) return;
    if (e.buttons === 0) {
      // a release the stage never saw: the drag is over
      onPointerEnd(e);
      return;
    }
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.on) {
      if (Math.hypot(dx, dy) <= DRAG_PX) return; // under the threshold it is still a click
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return; // a drag starts inside the stage (a jump out before it started is not one)
      d.on = true;
    }
    setView(panBy(d.v, dx, dy));
  };
  function onPointerEnd(e: PointerEvent<HTMLDivElement>): void {
    const d = drag.current;
    if (d === null || d.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }
  const onLostCapture = (e: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };
  const hasStage = placed !== null;
  useEffect(() => {
    const st = stageRef.current;
    if (st === null) return undefined;
    // a wheel zooms ONLY with ctrl/meta (a trackpad pinch arrives as ctrl+wheel); a plain wheel scrolls the page. A native listener: React's is passive.
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = st.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const f = Math.min(2, Math.max(0.5, Math.exp(-dy * 0.0025)));
      setView((v) => zoomAt(v, f, e.clientX - r.left, e.clientY - r.top));
    };
    st.addEventListener('wheel', onWheel, { passive: false });
    return () => st.removeEventListener('wheel', onWheel);
  }, [hasStage]);
  const onStageKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return; // keys on a node belong to the node
    const d = ARROWS[e.key];
    if (d !== undefined) {
      const dx = d === 'right' ? -PAN_KEY : d === 'left' ? PAN_KEY : 0;
      const dy = d === 'down' ? -PAN_KEY : d === 'up' ? PAN_KEY : 0;
      setView((v) => panBy(v, dx, dy));
    } else if (e.key === '+' || e.key === '=') zoomBy(ZOOM_STEP);
    else if (e.key === '-' || e.key === '_') zoomBy(1 / ZOOM_STEP);
    else if (e.key === '0') refit();
    else return;
    e.preventDefault();
  };

  // ---- nodes: selection, keyboard, focus
  const reg = useCallback((id: string, el: HTMLButtonElement | null): void => {
    if (el === null) nodeEls.current.delete(id);
    else nodeEls.current.set(id, el);
  }, []);
  const onSelect = useCallback((id: string): void => store.selectNode(selectedRef.current === id ? null : id), [store]);
  const lastFocus = useRef<{ id: string; title: string } | null>(null);
  const onFocusNode = useCallback((id: string): void => {
    lastFocus.current = { id, title: nodesRef.current.get(id)?.title ?? id };
    const b = placedRef.current?.boxes.get(id);
    if (b === undefined) return;
    const { box, left } = visibleBox();
    setView((v) => {
      const r = reveal({ ...v, x: v.x - left }, b, box, FIT_PAD); // the same maths in the visible box, then back to stage coordinates
      const x = r.x + left;
      return x === v.x && r.y === v.y ? v : { ...r, x };
    });
  }, []);
  const onNodeKey = useCallback((e: KeyboardEvent<HTMLElement>, id: string): void => {
    const d = ARROWS[e.key];
    if (d === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    const p = placedRef.current;
    const next = p === null ? null : neighbor(p, id, d);
    if (next !== null) nodeEls.current.get(next)?.focus({ preventScroll: true });
  }, []);
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const onBadge = useCallback(
    (id: string): void => {
      const p = pinsRef.current.get(id);
      if (p !== undefined) store.focusFinding(p.first);
    },
    [store],
  );
  const { focusNode } = props;
  useEffect(() => {
    focusNode.current = (id: string) => nodeEls.current.get(id)?.focus();
    return () => {
      focusNode.current = null;
    };
  }, [focusNode]);
  // Escape (anywhere in the map) clears the selection and brings the focus back to the node that was selected
  const onSectionKey = (e: KeyboardEvent<HTMLElement>): void => {
    if (e.key === 'Escape' && toolsOpen) {
      e.preventDefault();
      setToolsOpen(false);
      toolsToggle.current?.focus();
      return;
    }
    if (e.key !== 'Escape' || selectedNode === null) return;
    const el = nodeEls.current.get(selectedNode);
    store.selectNode(null);
    el?.focus({ preventScroll: true });
  };
  const toggleOrientation = (): void => {
    const next = used === 'horizontal' ? 'vertical' : 'horizontal';
    saveOrientation(local, next); // remembered only when the user picks one (a non-secret convenience)
    store.setOrientation(next);
  };

  // ---- the panel
  useLayoutEffect(() => {
    if (!focusDetails.current) return;
    focusDetails.current = false;
    closeDetails.current?.focus({ preventScroll: true });
  }, [selectedNode]);
  const selectListNode = (id: string, keyboard: boolean): void => {
    if (keyboard && selectedNode === id) closeDetails.current?.focus({ preventScroll: true });
    else {
      focusDetails.current = keyboard;
      store.selectNode(id);
    }
  };
  const selNode = selectedNode === null ? null : (nodeById.get(selectedNode) ?? null);
  const selHealth = selNode === null ? undefined : health.get(selNode.id);
  const panelFlows = useMemo(() => {
    if (selNode === null || gdata === null) return [];
    return gdata.flows.filter((f) => f.steps.some((s) => s.from === selNode.id || s.to === selNode.id)).map((f) => f.name);
  }, [selNode, gdata]);
  const panelFindings = useMemo(() => {
    if (selNode === null) return [];
    return (findings.data?.findings ?? []).filter((f) => !f.ignored && f.nodeId === selNode.id).map((f) => ({ finding: f, title: describe(lang, 'msg', f.message.code, f.message.args) }));
  }, [selNode, findings.data, lang]);

  const canSwitch = slot === 'ready' || slot === 'toobig';
  const { toggleTools } = props;
  useLayoutEffect(() => {
    if (!canSwitch || props.inert) return;
    toggleTools.current = () => {
      setToolsOpen((open) => !open);
      toolsToggle.current?.focus();
    };
    return () => {
      toggleTools.current = null;
    };
  }, [canSwitch, props.inert, toggleTools]);
  const chooseView = (next: 'map' | 'list'): void => {
    props.onChangeView(next);
    setToolsOpen(false);
    toolsToggle.current?.focus();
  };

  const sstate = mapView === 'list' && canSwitch ? 'ready' : slot === 'ready' && placed === null ? 'loading' : slot;
  const world = drawn === null || model === null ? null : drawn;
  const tf = `translate(${r2(view.x)}px, ${r2(view.y)}px) scale(${r2(view.k)})`;
  return (
    <section ref={sectionRef} className="map" data-testid="map" inert={props.inert === true} aria-label={t(lang, 'map.region')} data-state={sstate} data-orientation={used ?? 'horizontal'} data-layouts={layouts.current} onKeyDown={onSectionKey} onBlur={onSectionBlur}>
      <h2 className="sr">{t(lang, 'map.title')}</h2>
      {sstate !== 'ready' && (
        <p className={sstate === 'error' ? 'map-message err' : 'map-message'} data-testid="map-message" data-kind={sstate} role={sstate === 'error' ? 'alert' : undefined}>
          {sstate === 'loading' && t(lang, 'map.loading')}
          {sstate === 'empty' && t(lang, 'map.empty')}
          {sstate === 'toobig' && t(lang, 'map.tooBig', [model?.nodes.length ?? 0])}
          {sstate === 'error' && graph.error !== null && <Safe text={describe(lang, 'code', graph.error.code, graph.error.args)} />}
        </p>
      )}
      {canSwitch && (
        <div className="map-tools-wrap" onBlur={(e) => {
          if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setToolsOpen(false);
        }}>
          <button ref={toolsToggle} type="button" className="map-btn wide" data-testid="map-tools-toggle" aria-expanded={toolsOpen} aria-keyshortcuts="/" onClick={() => setToolsOpen(!toolsOpen)}>
            {t(lang, 'map.tools')}
          </button>
          <div className="map-tools" data-testid="map-tools" role="group" aria-label={t(lang, 'map.tools')} hidden={!toolsOpen}>
            <MapControls lang={lang} used={used ?? 'horizontal'} choice={orientation} onZoom={zoomBy} onFit={refit} onOrient={toggleOrientation} disabled={world === null} />
            {(['map', 'list'] as const).map((next) => (
              <button key={next} type="button" className="map-btn wide" aria-pressed={mapView === next} onClick={() => chooseView(next)}>
                {t(lang, `map.view.${next}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {mapView === 'list' && canSwitch && model !== null && (
        <div className="map-list" data-testid="map-list">
          {model.tiers.map((tier) => (
            <section key={tier.tier}>
              <h3>{tierName(lang, tier.tier)}</h3>
              <ul>
                {tier.ids.map((id) => {
                  const node = nodeById.get(id);
                  if (node === undefined) return null;
                  const status = health.get(id)?.status ?? 'grey';
                  return (
                    <li key={id}>
                      <button type="button" className="map-list-node" aria-pressed={id === selectedNode} ref={(el) => reg(id, el)} onClick={(e) => selectListNode(id, e.detail === 0)}>
                        <span><KindIcon kind={node.kind} /> <Safe text={node.title} /></span>
                        <span>{t(lang, `map.kind.${node.kind}`)}</span>
                        <span><HealthIcon health={status} /> {t(lang, `map.health.${status}`)}</span>
                        <span>{t(lang, 'map.list.findings', [pins.get(id)?.count ?? 0])}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
      {world !== null && model !== null && gdata !== null && (
        <>
          <div className="map-bar">
            <FlowPicker lang={lang} flows={gdata.flows} selected={flow === null ? null : flow.id} onSelect={(id) => store.selectFlow(id)} />
          </div>
          <div
            ref={stageRef}
            className="map-stage"
            data-testid="map-stage"
            role="group"
            aria-label={t(lang, 'map.title')}
            tabIndex={0}
            data-x={r2(view.x)}
            data-y={r2(view.y)}
            data-k={r2(view.k)}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            onLostPointerCapture={onLostCapture}
            onKeyDown={onStageKey}
          >
            <div className="map-world" data-testid="map-world" data-width={world.width} data-height={world.height} style={{ width: world.width, height: world.height, transform: tf }}>
              <MapEdges width={world.width} height={world.height} edges={world.edges} flowsOf={flowsOf} flowId={flow === null ? null : flow.id} touching={touching} chips={chips} />
              {model.tiers.map((tr) => {
                const first = world.boxes.get(tr.ids[0] ?? '');
                if (first === undefined) return null;
                const horizontal = used === 'horizontal';
                return (
                  <span key={tr.tier} className="map-tier-label" style={{ left: first.x, top: horizontal ? 18 : first.y - 28 }}>
                    <span data-testid="map-tier-label">{tierName(lang, tr.tier)}</span>
                    <small>{t(lang, 'map.tier.count', [tr.ids.length])}</small>
                  </span>
                );
              })}
              {model.nodes.map((n) => {
                const box = world.boxes.get(n.id);
                if (box === undefined) return null;
                const pin = pins.get(n.id);
                return (
                  <MapNode
                    key={n.id}
                    lang={lang}
                    nodeId={n.id}
                    title={n.title}
                    kind={n.kind}
                    tier={n.tier}
                    health={health.get(n.id)?.status ?? 'grey'}
                    findings={pin?.count ?? 0}
                    rec={pin?.rec ?? false}
                    selected={n.id === selectedNode}
                    dim={flow !== null && !inFlow.has(n.id)}
                    box={box}
                    onSelect={onSelect}
                    onBadge={onBadge}
                    onKey={onNodeKey}
                    onFocusNode={onFocusNode}
                    reg={reg}
                  />
                );
              })}
            </div>
          </div>
          {fitK < HINT_K && (
            <p className="map-hint" data-testid="map-fit-hint">
              {t(lang, 'map.hint.fit')}
            </p>
          )}
          {(world.unplaced ?? 0) > 0 && (
            <p className="map-hint" data-testid="map-unplaced-hint">
              {t(lang, 'map.hint.unplaced', [world.unplaced ?? 0])}
            </p>
          )}
        </>
      )}
      {sstate === 'ready' && (
        <div ref={floatRef} className={mapView === 'list' ? 'map-list-detail' : 'map-float'} data-testid="map-float">
          <NodePanel
            lang={lang}
            node={selNode}
            health={selHealth?.status ?? 'grey'}
            hits={selHealth === undefined ? null : selHealth.hits}
            p95={selHealth?.p95 ?? null}
            flows={panelFlows}
            findings={panelFindings}
            onFinding={store.focusFinding}
            closeRef={closeDetails}
            onClose={() => {
              if (mapView === 'list' && selectedNode !== null) nodeEls.current.get(selectedNode)?.focus();
              store.selectNode(null);
            }}
          />
          {mapView === 'map' && <FlowSteps lang={lang} steps={flow === null ? null : flow.steps} nodes={nodeById} />}
          {mapView === 'map' && (
            <details className="map-key">
              <summary>{t(lang, 'map.legend.title')}</summary>
              <Legend lang={lang} bare />
            </details>
          )}
        </div>
      )}
      <p className="sr" role="status" data-testid="map-status">
        {said}
      </p>
    </section>
  );
}
