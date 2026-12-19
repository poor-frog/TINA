"use client";
/** LandingKnowledgeGraphCard — Interactive Editorial Paper Knowledge Graph card paired beside
 *  LucianAutomationFlow (#201) in section#how of TinaLanding.
 *  Features:
 *  - Warm editorial paper + architectural dot-grid canvas matching TINA's landing system, with
 *    delicate blueprint compass rings, curved graphite/teal Bézier edges, animated TINA teal pulse
 *    beads, ink-outlined entity markers, and collision-checked paper/ink pill labels.
 *  - Clean 3-zone flex layout (editorial header, unobstructed interactive canvas, docked footer
 *    inspector + zoom stepper) so HUD chrome never collides with graph nodes.
 *  - Full pointer interactivity: drag any node (elastic damped spring physics), pan canvas, click
 *    to focus 1-hop neighborhood, zoom via HUD or Ctrl/Cmd+Wheel, and reset view cleanly. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { SlidingNumber } from "@animate-ui/react/primitives/texts/sliding-number";
import "./landingKnowledgeGraph.css";

export type LandingGraphNodeType = "person" | "meeting" | "organization" | "task" | "wiki" | "tag";

interface GraphNodeDef {
  id: string;
  type: LandingGraphNodeType;
  labelVi: string;
  labelEn: string;
  metaVi: string;
  metaEn: string;
  /** Curated world coordinates centered around (0, 0) for an immediately balanced composition. */
  x: number;
  y: number;
  /** Base star visual radius before degree scaling. */
  size: number;
}

interface GraphEdgeDef {
  from: string;
  to: string;
  kind: "link" | "tag";
  curve: number;
}

interface SimNodeState {
  id: string;
  x: number;
  y: number;
  homeX: number;
  homeY: number;
  vx: number;
  vy: number;
  radius: number;
  phase: number;
  pinned: boolean;
}

interface CameraState {
  tx: number;
  ty: number;
  scale: number;
}

const NODE_COLORS: Record<LandingGraphNodeType, string> = {
  person: "#176b5b",
  meeting: "#0d9488",
  organization: "#4f46e5",
  task: "#d97706",
  wiki: "#0284c7",
  tag: "#64748b",
};

const TYPE_LABELS: Record<"vi" | "en", Record<LandingGraphNodeType, string>> = {
  vi: {
    person: "Con người",
    meeting: "Cuộc họp",
    organization: "Tổ chức",
    task: "Action item",
    wiki: "Trang Wiki",
    tag: "Thẻ chủ đề",
  },
  en: {
    person: "Person",
    meeting: "Meeting",
    organization: "Organization",
    task: "Action item",
    wiki: "Wiki page",
    tag: "Topic tag",
  },
};

const GRAPH_NODES: readonly GraphNodeDef[] = [
  // Primary spotlight cluster (inspired by real TINA workspace constellation, elevated)
  {
    id: "jane",
    type: "person",
    labelVi: "Jane Liu",
    labelEn: "Jane Liu",
    metaVi: "VP Engineering · Acme Corp · Chốt triển khai Q4",
    metaEn: "VP Engineering · Acme Corp · Q4 rollout sponsor",
    x: 42,
    y: 4,
    size: 13.5,
  },
  {
    id: "acme",
    type: "organization",
    labelVi: "Acme Corp",
    labelEn: "Acme Corp",
    metaVi: "Đối tác Enterprise Q4 · Singapore",
    metaEn: "Enterprise Q4 Partner · Singapore",
    x: -18,
    y: -86,
    size: 12,
  },
  {
    id: "intro-call",
    type: "meeting",
    labelVi: "Acme Intro Call",
    labelEn: "Acme Intro Call",
    metaVi: "Cuộc họp 18/11 · Song ngữ VI + EN · Đã trích dẫn",
    metaEn: "Nov 18 call · Bilingual VI + EN · Cited",
    x: -94,
    y: 36,
    size: 12.2,
  },
  {
    id: "minh",
    type: "person",
    labelVi: "Minh Nguyễn",
    labelEn: "Minh Nguyen",
    metaVi: "Product Lead · Chủ trì kế hoạch Q4",
    metaEn: "Product Lead · Q4 rollout owner",
    x: -102,
    y: -44,
    size: 9.2,
  },
  {
    id: "tag-dm",
    type: "tag",
    labelVi: "#decision-maker",
    labelEn: "#decision-maker",
    metaVi: "Thẻ nhận diện người ra quyết định",
    metaEn: "Stakeholder decision-maker tag",
    x: -46,
    y: 88,
    size: 6.8,
  },
  {
    id: "tag-eng",
    type: "tag",
    labelVi: "#engineering",
    labelEn: "#engineering",
    metaVi: "Nhóm kỹ thuật & kiến trúc tích hợp",
    metaEn: "Engineering & integration cluster",
    x: 152,
    y: 66,
    size: 6.8,
  },
  {
    id: "task-sec",
    type: "task",
    labelVi: "Đánh giá bảo mật",
    labelEn: "Security Review",
    metaVi: "Tasks · Hạn Thứ 4 · Linh phụ trách",
    metaEn: "Tasks · Due Wed · Owned by Linh",
    x: 148,
    y: -36,
    size: 9.4,
  },
  // Rich 2nd-hop TINA Knowledge Ecosystem
  {
    id: "q4-sync",
    type: "meeting",
    labelVi: "Họp chốt Q4",
    labelEn: "Q4 Launch Sync",
    metaVi: "Trực tiếp · Đã gọi “Tina ơi” · 3 Action Items",
    metaEn: "Live call · “Tina ơi” voice Q&A · 3 tasks",
    x: 64,
    y: -112,
    size: 10.2,
  },
  {
    id: "linh",
    type: "person",
    labelVi: "Linh Hoàng",
    labelEn: "Linh Hoang",
    metaVi: "Operations · Phụ trách bảo mật & vận hành",
    metaEn: "Operations · Security & pilot lead",
    x: 236,
    y: 22,
    size: 8.6,
  },
  {
    id: "tina-agent",
    type: "wiki",
    labelVi: "TINA Agent",
    labelEn: "TINA Agent",
    metaVi: "Trợ lý giọng nói kèm trích dẫn câu gốc",
    metaEn: "Voice assistant with source quotes",
    x: -186,
    y: -14,
    size: 9.8,
  },
  {
    id: "wiki-brief",
    type: "wiki",
    labelVi: "Tóm tắt điều hành",
    labelEn: "Executive Brief",
    metaVi: "My Space · Tự động tổng hợp sau họp",
    metaEn: "My Space · Auto-compiled post-meeting brief",
    x: -180,
    y: 58,
    size: 8.4,
  },
  {
    id: "task-pilot",
    type: "task",
    labelVi: "Chạy thử 20 nhân sự",
    labelEn: "20-Seat Pilot",
    metaVi: "Tasks · Khởi động tuần sau",
    metaEn: "Tasks · Starts next week",
    x: 214,
    y: -96,
    size: 8.2,
  },
  {
    id: "wiki-playbook",
    type: "wiki",
    labelVi: "Cẩm nang Wiki",
    labelEn: "Team Playbook",
    metaVi: "Team Space · Quy trình triển khai Enterprise",
    metaEn: "Team Space · Enterprise rollout handbook",
    x: -192,
    y: -92,
    size: 8.2,
  },
  {
    id: "roadmap",
    type: "wiki",
    labelVi: "Lộ trình Q4",
    labelEn: "Q4 Roadmap",
    metaVi: "Team Wiki · Đã đồng bộ [[Acme Corp]]",
    metaEn: "Team Wiki · Linked to [[Acme Corp]]",
    x: 56,
    y: 88,
    size: 8.4,
  },
  {
    id: "tag-discovery",
    type: "tag",
    labelVi: "#discovery",
    labelEn: "#discovery",
    metaVi: "Giai đoạn khảo sát nhu cầu khách hàng",
    metaEn: "Customer discovery stage tag",
    x: -98,
    y: -112,
    size: 6,
  },
  {
    id: "tag-prospect",
    type: "tag",
    labelVi: "#enterprise",
    labelEn: "#enterprise",
    metaVi: "Tài khoản khách hàng doanh nghiệp",
    metaEn: "Enterprise customer segment tag",
    x: 112,
    y: -86,
    size: 5.8,
  },
  {
    id: "tag-bilingual",
    type: "tag",
    labelVi: "#song-ngu",
    labelEn: "#bilingual-ai",
    metaVi: "Phiên âm & dịch song ngữ VI + EN",
    metaEn: "Live VI + EN transcription tag",
    x: -252,
    y: -48,
    size: 5.8,
  },
  {
    id: "tag-voice",
    type: "tag",
    labelVi: "#tina-voice",
    labelEn: "#tina-voice",
    metaVi: "Phản hồi bằng giọng nói ngay trong họp",
    metaEn: "In-call spoken voice response tag",
    x: -248,
    y: 26,
    size: 5.8,
  },
];

const GRAPH_EDGES: readonly GraphEdgeDef[] = [
  // Core spotlight cluster around Jane Liu
  { from: "jane", to: "acme", kind: "link", curve: 14 },
  { from: "jane", to: "minh", kind: "link", curve: -12 },
  { from: "jane", to: "intro-call", kind: "link", curve: 10 },
  { from: "jane", to: "tag-dm", kind: "tag", curve: -14 },
  { from: "jane", to: "tag-eng", kind: "tag", curve: 12 },
  { from: "jane", to: "task-sec", kind: "link", curve: -10 },

  // Cross-links across meetings, people, orgs, tasks, and wiki
  { from: "acme", to: "minh", kind: "link", curve: 10 },
  { from: "acme", to: "intro-call", kind: "link", curve: -16 },
  { from: "acme", to: "q4-sync", kind: "link", curve: 12 },
  { from: "acme", to: "tag-discovery", kind: "tag", curve: -10 },
  { from: "acme", to: "tag-prospect", kind: "tag", curve: 10 },

  { from: "intro-call", to: "minh", kind: "link", curve: -10 },
  { from: "intro-call", to: "tina-agent", kind: "link", curve: 12 },
  { from: "intro-call", to: "wiki-brief", kind: "link", curve: -10 },
  { from: "intro-call", to: "roadmap", kind: "link", curve: 14 },

  { from: "q4-sync", to: "task-sec", kind: "link", curve: 12 },
  { from: "q4-sync", to: "task-pilot", kind: "link", curve: -12 },
  { from: "q4-sync", to: "tag-prospect", kind: "tag", curve: 8 },
  { from: "q4-sync", to: "minh", kind: "link", curve: -14 },

  { from: "task-sec", to: "linh", kind: "link", curve: 12 },
  { from: "task-sec", to: "tag-eng", kind: "tag", curve: -10 },
  { from: "task-pilot", to: "linh", kind: "link", curve: 14 },

  { from: "tina-agent", to: "wiki-playbook", kind: "link", curve: -12 },
  { from: "tina-agent", to: "wiki-brief", kind: "link", curve: 10 },
  { from: "tina-agent", to: "tag-bilingual", kind: "tag", curve: -8 },
  { from: "tina-agent", to: "tag-voice", kind: "tag", curve: 10 },

  { from: "minh", to: "wiki-playbook", kind: "link", curve: 10 },
  { from: "roadmap", to: "tag-eng", kind: "tag", curve: 12 },
  { from: "roadmap", to: "tag-dm", kind: "tag", curve: -10 },
  { from: "wiki-brief", to: "tag-dm", kind: "tag", curve: 10 },
  { from: "linh", to: "tag-eng", kind: "tag", curve: 10 },
];

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
) {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function createInitialSim(): Map<string, SimNodeState> {
  const map = new Map<string, SimNodeState>();
  GRAPH_NODES.forEach((n, idx) => {
    map.set(n.id, {
      id: n.id,
      x: n.x,
      y: n.y,
      homeX: n.x,
      homeY: n.y,
      vx: 0,
      vy: 0,
      radius: n.size,
      phase: idx * 1.17,
      pinned: false,
    });
  });
  return map;
}

function computeFitCamera(w: number, h: number): CameraState {
  const spanW = 540;
  const spanH = 248;
  const availW = Math.max(240, w - 44);
  const availH = Math.max(150, h - 42);
  const scale = Math.max(0.55, Math.min(1.12, Math.min(availW / spanW, availH / spanH)));
  return {
    tx: w * 0.5 + 8 * scale,
    ty: h * 0.48,
    scale,
  };
}

function getCardCopy(lang: "vi" | "en") {
  if (lang === "vi") {
    return {
      heading: "Bản đồ tri thức TINA",
      sub: "18 mục liên kết · Kéo node hoặc di chuyển bản đồ",
      linksCount: (n: number) => `${n} liên kết`,
      zoomIn: "Phóng to đồ thị",
      zoomOut: "Thu nhỏ đồ thị",
      canvasAria: "Đồ thị tri thức tương tác TINA — kéo từng nút hoặc kéo nền để di chuyển bản đồ",
      legend: [
        { type: "person" as const, label: "Người" },
        { type: "meeting" as const, label: "Cuộc họp" },
        { type: "organization" as const, label: "Tổ chức" },
        { type: "task" as const, label: "Đầu việc" },
        { type: "wiki" as const, label: "Wiki" },
      ],
    };
  }
  return {
    heading: "TINA Knowledge Graph",
    sub: "18 linked items · Drag nodes or pan map",
    linksCount: (n: number) => `${n} links`,
    zoomIn: "Zoom in graph",
    zoomOut: "Zoom out graph",
    canvasAria: "Interactive TINA Knowledge Graph — drag individual nodes or pan the canvas",
    legend: [
      { type: "person" as const, label: "People" },
      { type: "meeting" as const, label: "Meetings" },
      { type: "organization" as const, label: "Orgs" },
      { type: "task" as const, label: "Tasks" },
      { type: "wiki" as const, label: "Wiki" },
    ],
  };
}

export function LandingKnowledgeGraphCard({
  lang = "en",
  pulseKey = 0,
}: {
  lang?: "vi" | "en";
  pulseKey?: number;
}) {
  const copy = getCardCopy(lang);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [selectedId, setSelectedId] = useState<string>("jane");
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [panning, setPanning] = useState<boolean>(false);
  const [draggingNode, setDraggingNode] = useState<boolean>(false);

  const simRef = useRef<Map<string, SimNodeState>>(createInitialSim());
  const cameraRef = useRef<CameraState>({ tx: 340, ty: 140, scale: 1 });
  const viewportRef = useRef<{ w: number; h: number }>({ w: 680, h: 274 });
  const alphaRef = useRef<number>(0);
  const focusAuraRef = useRef<{ x: number; y: number }>({ x: 360, y: 140 });
  const rippleRef = useRef<{ startedAt: number } | null>(null);

  const dragNodeRef = useRef<{ id: string; startX: number; startY: number; moved: boolean } | null>(null);
  const panRef = useRef<{ startX: number; startY: number; tx: number; ty: number; moved: boolean } | null>(null);

  const nodeMap = useMemo(() => new Map(GRAPH_NODES.map((n) => [n.id, n])), []);

  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const n of GRAPH_NODES) map.set(n.id, new Set());
    for (const e of GRAPH_EDGES) {
      map.get(e.from)?.add(e.to);
      map.get(e.to)?.add(e.from);
    }
    return map;
  }, []);

  // Trigger a celebratory shockwave ripple when sibling Automation Flow finishes a run
  useEffect(() => {
    if (pulseKey > 0) {
      rippleRef.current = { startedAt: performance.now() };
      alphaRef.current = Math.max(alphaRef.current, 0.25);
    }
  }, [pulseKey]);

  const selectedNode = nodeMap.get(selectedId) ?? GRAPH_NODES[0];
  const selectedLinkCount = adjacency.get(selectedNode.id)?.size ?? 0;

  const stepZoom = useCallback((factor: number) => {
    const { w, h } = viewportRef.current;
    const cam = cameraRef.current;
    const nextScale = Math.max(0.45, Math.min(2.2, cam.scale * factor));
    const cx = w / 2;
    const cy = h / 2;
    const wx = (cx - cam.tx) / cam.scale;
    const wy = (cy - cam.ty) / cam.scale;
    cameraRef.current = {
      scale: nextScale,
      tx: cx - wx * nextScale,
      ty: cy - wy * nextScale,
    };
    setZoomPct(Math.round(nextScale * 100));
  }, []);

  const renderStateRef = useRef({
    lang,
    selectedId,
    hoveredId,
  });
  renderStateRef.current = { lang, selectedId, hoveredId };

  // Main 60fps Canvas Render & Elastic Spring Simulation Loop
  useEffect(() => {
    const wrap = stageRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let initializedCamera = false;

    const syncSize = () => {
      const w = Math.max(280, wrap.clientWidth || 680);
      const h = Math.max(200, wrap.clientHeight || 274);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const changed = viewportRef.current.w !== w || viewportRef.current.h !== h;
      viewportRef.current = { w, h };
      if (!initializedCamera) {
        initializedCamera = true;
        const cam = computeFitCamera(w, h);
        cameraRef.current = cam;
        focusAuraRef.current = { x: w * 0.54, y: h * 0.5 };
        setZoomPct(Math.round(cam.scale * 100));
      } else if (changed && !dragNodeRef.current && !panRef.current) {
        const cam = computeFitCamera(w, h);
        cameraRef.current = cam;
        setZoomPct(Math.round(cam.scale * 100));
      }
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      return { w, h, dpr };
    };

    syncSize();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncSize()) : null;
    ro?.observe(wrap);

    const startMs = performance.now();
    let rafId = 0;
    let inView = true;
    let tabVisible = typeof document === "undefined" || document.visibilityState !== "hidden";

    const scheduleFrame = () => {
      if (!rafId && inView && tabVisible) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    const stopLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const stepElasticPhysics = (activeAlpha: number) => {
      const sim = simRef.current;
      const list = [...sim.values()];

      // 1. Soft home anchor + spring edge pull when dragging or settling
      for (const edge of GRAPH_EDGES) {
        const a = sim.get(edge.from);
        const b = sim.get(edge.to);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const homeDist = Math.max(54, Math.hypot(b.homeX - a.homeX, b.homeY - a.homeY));
        const stiffness = edge.kind === "tag" ? 0.04 : 0.062;
        const force = (dist - homeDist) * stiffness * activeAlpha;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (!a.pinned) {
          a.vx += fx;
          a.vy += fy;
        }
        if (!b.pinned) {
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      // 2. Gentle collision cushion so dragged nodes never pile up tightly
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.max(0.5, Math.hypot(dx, dy));
          const minDist = a.radius + b.radius + 32;
          if (dist < minDist) {
            const push = (minDist - dist) * 0.14 * activeAlpha;
            const fx = (dx / dist) * push;
            const fy = (dy / dist) * push;
            if (!a.pinned) {
              a.vx -= fx;
              a.vy -= fy;
            }
            if (!b.pinned) {
              b.vx += fx;
              b.vy += fy;
            }
          }
        }
      }

      // 3. Soft home tether keeps the graph gracefully composed after dragging
      for (const node of list) {
        if (node.pinned) {
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        node.vx += (node.homeX - node.x) * 0.012 * activeAlpha;
        node.vy += (node.homeY - node.y) * 0.012 * activeAlpha;
        node.vx *= 0.84;
        node.vy *= 0.84;
        node.x += node.vx;
        node.y += node.vy;
      }
    };

    const drawFrame = (now: number) => {
      const { w, h, dpr } = syncSize();
      const st = renderStateRef.current;
      const sim = simRef.current;
      const cam = cameraRef.current;

      if (alphaRef.current > 0.005 || dragNodeRef.current) {
        const a = dragNodeRef.current ? Math.max(alphaRef.current, 0.36) : alphaRef.current;
        stepElasticPhysics(a);
        if (!dragNodeRef.current) {
          alphaRef.current *= 0.955;
          if (alphaRef.current < 0.005) alphaRef.current = 0;
        }
      }

      const t = reducedMotion ? 0 : (now - startMs) * 0.001;
      const focusId = st.hoveredId ?? st.selectedId;
      const focusNeighbors = new Set<string>([focusId]);
      for (const neighbor of adjacency.get(focusId) ?? []) {
        focusNeighbors.add(neighbor);
      }

      // Compute screen positions with subtle organic orbital breathing
      const screenPos = new Map<string, { x: number; y: number; r: number }>();
      for (const def of GRAPH_NODES) {
        const sn = sim.get(def.id);
        if (!sn) continue;
        const driftX = !reducedMotion && !sn.pinned ? Math.cos(t * 0.62 + sn.phase) * 1.4 : 0;
        const driftY = !reducedMotion && !sn.pinned ? Math.sin(t * 0.54 + sn.phase * 1.25) * 1.4 : 0;
        screenPos.set(def.id, {
          x: (sn.x + driftX) * cam.scale + cam.tx,
          y: (sn.y + driftY) * cam.scale + cam.ty,
          r: Math.max(3.6, sn.radius * Math.pow(cam.scale, 0.62)),
        });
      }

      const focusPos = screenPos.get(focusId);
      if (focusPos) {
        focusAuraRef.current.x += (focusPos.x - focusAuraRef.current.x) * 0.09;
        focusAuraRef.current.y += (focusPos.y - focusAuraRef.current.y) * 0.09;
      }

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // 1. Clean Editorial Paper Canvas + Subtle Architectural Dot Grid (matches LucianAutomationFlow)
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);

      // Gentle warm-teal tint aura following the focused entity
      const focusDef = nodeMap.get(focusId);
      const spotlightHex = focusDef ? NODE_COLORS[focusDef.type] : "#176b5b";
      const spotR = Math.max(w, h) * 0.36;
      const spotGrad = ctx.createRadialGradient(
        focusAuraRef.current.x,
        focusAuraRef.current.y,
        4,
        focusAuraRef.current.x,
        focusAuraRef.current.y,
        spotR,
      );
      spotGrad.addColorStop(0, hexToRgba(spotlightHex, 0.085));
      spotGrad.addColorStop(0.55, "rgba(23, 107, 91, 0.025)");
      spotGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = spotGrad;
      ctx.fillRect(0, 0, w, h);

      // 2. Subtle Pan-Linked Architectural Dot Matrix (14px pitch matching .u201)
      const pitch = 14;
      const offX = ((cam.tx * 0.35) % pitch + pitch) % pitch;
      const offY = ((cam.ty * 0.35) % pitch + pitch) % pitch;
      ctx.fillStyle = "rgba(12, 13, 10, 0.095)";
      for (let gx = offX; gx < w; gx += pitch) {
        for (let gy = offY; gy < h; gy += pitch) {
          ctx.fillRect(gx - 0.5, gy - 0.5, 1.15, 1.15);
        }
      }

      // 3. Delicate Blueprint Compass Rings anchored to graph center
      ctx.save();
      ctx.strokeStyle = "rgba(12, 13, 10, 0.048)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 5]);
      for (const ringR of [88, 162, 236]) {
        ctx.beginPath();
        ctx.arc(cam.tx, cam.ty, ringR * cam.scale, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();

      // Optional ink shockwave ripple expanding from focused entity
      if (rippleRef.current && focusPos && !reducedMotion) {
        const elapsed = (now - rippleRef.current.startedAt) / 1000;
        if (elapsed < 1.15) {
          const p = elapsed / 1.15;
          const eased = 1 - Math.pow(1 - p, 3);
          const rr = focusPos.r + eased * 150;
          ctx.save();
          ctx.strokeStyle = hexToRgba(spotlightHex, (1 - p) * 0.42);
          ctx.lineWidth = 1.8 * (1 - p) + 0.5;
          ctx.beginPath();
          ctx.arc(focusPos.x, focusPos.y, rr, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        } else {
          rippleRef.current = null;
        }
      }

      // 4. Architectural Curved Edges + Traveling TINA Teal Pulse Beads
      ctx.lineCap = "round";
      GRAPH_EDGES.forEach((edge, edgeIdx) => {
        const a = screenPos.get(edge.from);
        const b = screenPos.get(edge.to);
        if (!a || !b) return;
        const touchesFocus = edge.from === focusId || edge.to === focusId;

        // Compute gentle perpendicular Bézier control point
        const mx = (a.x + b.x) * 0.5;
        const my = (a.y + b.y) * 0.5;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        const cpx = mx + (-dy / len) * edge.curve * cam.scale * 0.55;
        const cpy = my + (dx / len) * edge.curve * cam.scale * 0.55;

        if (touchesFocus) {
          const fromDef = nodeMap.get(edge.from);
          const toDef = nodeMap.get(edge.to);
          const cA = fromDef ? NODE_COLORS[fromDef.type] : "#176b5b";
          const cB = toDef ? NODE_COLORS[toDef.type] : "#0d9488";

          // Subtle soft mint under-wash
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.quadraticCurveTo(cpx, cpy, b.x, b.y);
          ctx.strokeStyle = hexToRgba(cA, 0.14);
          ctx.lineWidth = 4.6;
          ctx.stroke();

          // Crisp editorial ink edge
          const coreGrad = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
          coreGrad.addColorStop(0, hexToRgba(cA, 0.92));
          coreGrad.addColorStop(1, hexToRgba(cB, 0.88));
          ctx.save();
          if (edge.kind === "tag") ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.quadraticCurveTo(cpx, cpy, b.x, b.y);
          ctx.strokeStyle = coreGrad;
          ctx.lineWidth = 1.7;
          ctx.stroke();
          ctx.restore();

          // Animated TINA teal signal bead travelling along active edge
          if (!reducedMotion) {
            const u = (t * 0.38 + edgeIdx * 0.19) % 1;
            const inv = 1 - u;
            const px = inv * inv * a.x + 2 * inv * u * cpx + u * u * b.x;
            const py = inv * inv * a.y + 2 * inv * u * cpy + u * u * b.y;
            ctx.fillStyle = "rgba(110, 231, 183, 0.45)";
            ctx.beginPath();
            ctx.arc(px, py, 5.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = "#176b5b";
            ctx.beginPath();
            ctx.arc(px, py, 2.5, 0, Math.PI * 2);
            ctx.fill();
          }
        } else {
          // Fine warm graphite background web
          ctx.save();
          if (edge.kind === "tag") ctx.setLineDash([2.5, 3.5]);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.quadraticCurveTo(cpx, cpy, b.x, b.y);
          ctx.strokeStyle =
            edge.kind === "tag" ? "rgba(12, 13, 10, 0.085)" : "rgba(12, 13, 10, 0.12)";
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.restore();
        }
      });

      // 5. Crisp Ink-Outlined Editorial Nodes (inactive first, active 1-hop cluster on top)
      const orderedNodes = [...GRAPH_NODES].sort((a, b) => {
        const rank = (id: string) => (id === focusId ? 3 : focusNeighbors.has(id) ? 2 : 1);
        return rank(a.id) - rank(b.id);
      });

      for (const def of orderedNodes) {
        const pos = screenPos.get(def.id);
        if (!pos) continue;
        const isFocus = def.id === focusId;
        const isNeighbor = focusNeighbors.has(def.id);
        const color = NODE_COLORS[def.type];
        const drawR = isFocus ? Math.max(8, pos.r * 0.96) : isNeighbor ? Math.max(6.2, pos.r * 0.8) : Math.max(4.4, pos.r * 0.62);

        if (isNeighbor) {
          // Soft editorial tint halo
          ctx.fillStyle = hexToRgba(color, isFocus ? 0.14 : 0.09);
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, drawR + (isFocus ? 7.5 : 4.2), 0, Math.PI * 2);
          ctx.fill();

          // Crisp white knock-out cushion so edges never clash with node rim
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, drawR + 2, 0, Math.PI * 2);
          ctx.fill();

          // Solid editorial marker fill + crisp ink outline
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, drawR, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = isFocus ? "#0c0d0a" : "rgba(12, 13, 10, 0.78)";
          ctx.lineWidth = isFocus ? 1.8 : 1.25;
          ctx.stroke();

          // Clean white center pip on active nodes
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, Math.max(2, drawR * (isFocus ? 0.34 : 0.28)), 0, Math.PI * 2);
          ctx.fill();

          // Subtle rotating blueprint focus ring on the selected entity
          if (isFocus) {
            const pulse = reducedMotion ? 0 : Math.sin(t * 2.2) * 0.85;
            ctx.save();
            ctx.translate(pos.x, pos.y);
            ctx.rotate(t * 0.28);
            ctx.setLineDash([4, 4]);
            ctx.strokeStyle = "rgba(12, 13, 10, 0.42)";
            ctx.lineWidth = 1.15;
            ctx.beginPath();
            ctx.arc(0, 0, drawR + 6.5 + pulse * 0.5, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
        } else {
          // Quiet background entity (paper-filled with crisp subtle colored outline)
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, drawR + 1, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = hexToRgba(color, 0.22);
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, drawR, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = hexToRgba(color, 0.56);
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }
      }

      // 6. Crisp Editorial Paper & Ink Pill Labels (collision-checked)
      const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      const labelOrder = [...GRAPH_NODES].sort((a, b) => {
        const score = (n: GraphNodeDef) =>
          (n.id === focusId ? 1000 : 0) + (focusNeighbors.has(n.id) ? 400 : 0) + n.size * 8;
        return score(b) - score(a);
      });

      ctx.textAlign = "left";
      ctx.textBaseline = "middle";

      for (const def of labelOrder) {
        const pos = screenPos.get(def.id);
        if (!pos) continue;
        const isFocus = def.id === focusId;
        const isNeighbor = focusNeighbors.has(def.id);
        if (pos.x < 14 || pos.x > w - 14 || pos.y < 10 || pos.y > h - 22) continue;
        const label = st.lang === "vi" ? def.labelVi : def.labelEn;
        const fontSize = isFocus ? 11.5 : isNeighbor ? 10.5 : 9.8;
        ctx.font = `${isFocus ? 700 : isNeighbor ? 650 : 500} ${fontSize}px "Inter", system-ui, -apple-system, sans-serif`;

        const textW = ctx.measureText(label).width;
        const dotSpace = isNeighbor ? 10 : 0;
        const padX = isNeighbor ? 8 : 5;
        const pillW = textW + padX * 2 + dotSpace;
        const pillH = isFocus ? 22 : isNeighbor ? 20 : 16;
        const lx = Math.max(8, Math.min(w - pillW - 8, pos.x - pillW / 2));
        const ly = pos.y + pos.r + (isFocus ? 10 : 6);

        const box = { x1: lx - 2, y1: ly - 2, x2: lx + pillW + 2, y2: ly + pillH + 2 };
        if (!isFocus) {
          const overlaps = placedBoxes.some(
            (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2),
          );
          if (overlaps) continue;
        }
        placedBoxes.push(box);

        if (isNeighbor) {
          // Subtle tactile editorial shadow under active pills
          ctx.save();
          drawRoundedRect(ctx, lx, ly + 1.5, pillW, pillH, 999);
          ctx.fillStyle = isFocus ? "rgba(12, 13, 10, 0.22)" : "rgba(12, 13, 10, 0.08)";
          ctx.fill();
          ctx.restore();

          drawRoundedRect(ctx, lx, ly, pillW, pillH, 999);
          ctx.fillStyle = isFocus ? "#0c0d0a" : "#ffffff";
          ctx.fill();
          ctx.strokeStyle = isFocus ? "#0c0d0a" : "rgba(12, 13, 10, 0.22)";
          ctx.lineWidth = isFocus ? 1.2 : 1;
          ctx.stroke();

          ctx.fillStyle = isFocus ? "#6ee7b7" : NODE_COLORS[def.type];
          ctx.beginPath();
          ctx.arc(lx + padX + 2.5, ly + pillH / 2, 2.7, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = isFocus ? "#ffffff" : "#0c0d0a";
          ctx.fillText(label, lx + padX + dotSpace, ly + pillH / 2 + 0.5);
        } else {
          ctx.fillStyle = "rgba(47, 49, 43, 0.55)";
          ctx.fillText(label, lx + padX, ly + pillH / 2 + 0.5);
        }
      }

      ctx.restore();
      rafId = 0;
      if (!reducedMotion && inView && tabVisible) {
        rafId = window.requestAnimationFrame(drawFrame);
      }
    };

    const io =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              inView = entries.some((entry) => entry.isIntersecting);
              if (inView && tabVisible) scheduleFrame();
              else stopLoop();
            },
            { threshold: 0.02 },
          )
        : null;
    io?.observe(wrap);

    const onVisibility = () => {
      tabVisible = document.visibilityState !== "hidden";
      if (inView && tabVisible) scheduleFrame();
      else stopLoop();
    };
    document.addEventListener("visibilitychange", onVisibility);

    scheduleFrame();
    return () => {
      stopLoop();
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      ro?.disconnect();
    };
  }, [adjacency, nodeMap]);

  // Hit-testing helper in canvas screen coordinates
  const hitTest = useCallback((screenX: number, screenY: number): string | null => {
    const cam = cameraRef.current;
    const wx = (screenX - cam.tx) / cam.scale;
    const wy = (screenY - cam.ty) / cam.scale;
    let bestId: string | null = null;
    let bestDist = Infinity;
    const minHit = 18 / Math.max(0.45, cam.scale);

    for (const node of simRef.current.values()) {
      const dist = Math.hypot(wx - node.x, wy - node.y);
      const hitR = Math.max(node.radius + 9, minHit);
      if (dist <= hitR && dist < bestDist) {
        bestDist = dist;
        bestId = node.id;
      }
    }
    return bestId;
  }, []);

  const localPoint = (e: ReactPointerEvent<HTMLCanvasElement> | ReactWheelEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const { x, y } = localPoint(e);
    const hitId = hitTest(x, y);
    e.currentTarget.setPointerCapture?.(e.pointerId);

    if (hitId) {
      const sn = simRef.current.get(hitId);
      if (sn) sn.pinned = true;
      dragNodeRef.current = { id: hitId, startX: e.clientX, startY: e.clientY, moved: false };
      setSelectedId(hitId);
      setDraggingNode(true);
      alphaRef.current = Math.max(alphaRef.current, 0.45);
      return;
    }

    panRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      tx: cameraRef.current.tx,
      ty: cameraRef.current.ty,
      moved: false,
    };
    setPanning(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const { x, y } = localPoint(e);

    if (dragNodeRef.current) {
      const sn = simRef.current.get(dragNodeRef.current.id);
      if (sn) {
        const cam = cameraRef.current;
        const wx = (x - cam.tx) / cam.scale;
        const wy = (y - cam.ty) / cam.scale;
        if (Math.hypot(e.clientX - dragNodeRef.current.startX, e.clientY - dragNodeRef.current.startY) > 3) {
          dragNodeRef.current.moved = true;
        }
        sn.x = wx;
        sn.y = wy;
        sn.homeX = wx;
        sn.homeY = wy;
        sn.vx = 0;
        sn.vy = 0;
        alphaRef.current = Math.max(alphaRef.current, 0.42);
      }
      return;
    }

    if (panRef.current) {
      const dx = e.clientX - panRef.current.startX;
      const dy = e.clientY - panRef.current.startY;
      if (Math.hypot(dx, dy) > 3) panRef.current.moved = true;
      cameraRef.current = {
        ...cameraRef.current,
        tx: panRef.current.tx + dx,
        ty: panRef.current.ty + dy,
      };
      return;
    }

    const hitId = hitTest(x, y);
    if (hitId !== hoveredId) setHoveredId(hitId);
  };

  const handlePointerUp = () => {
    if (dragNodeRef.current) {
      const sn = simRef.current.get(dragNodeRef.current.id);
      if (sn) sn.pinned = false;
      if (!dragNodeRef.current.moved) {
        rippleRef.current = { startedAt: performance.now() };
      }
      dragNodeRef.current = null;
      setDraggingNode(false);
      return;
    }
    panRef.current = null;
    setPanning(false);
  };

  const handlePointerLeave = () => {
    if (!dragNodeRef.current) setHoveredId(null);
  };

  // Only zoom on Ctrl/Cmd+Wheel (pinch zoom) so regular landing page scrolling is never hijacked
  const handleWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const { x, y } = localPoint(e);
    const cam = cameraRef.current;
    const factor = e.deltaY < 0 ? 1.1 : 0.91;
    const nextScale = Math.max(0.45, Math.min(2.2, cam.scale * factor));
    const wx = (x - cam.tx) / cam.scale;
    const wy = (y - cam.ty) / cam.scale;
    cameraRef.current = {
      scale: nextScale,
      tx: x - wx * nextScale,
      ty: y - wy * nextScale,
    };
    setZoomPct(Math.round(nextScale * 100));
  };

  const selectedLabel = lang === "vi" ? selectedNode.labelVi : selectedNode.labelEn;
  const selectedMeta = lang === "vi" ? selectedNode.metaVi : selectedNode.metaEn;
  const selectedTypeLabel = TYPE_LABELS[lang][selectedNode.type];
  const selectedColor = NODE_COLORS[selectedNode.type];

  return (
    <div
      className="tina-kg-card"
      data-testid="landing-knowledge-graph"
      data-selected-node={selectedNode.id}
    >
      <div className="tina-kg-hd">
        <div className="tina-kg-title">
          <b>{copy.heading}</b>
          <small>{copy.sub}</small>
        </div>
      </div>

      <div ref={stageRef} className="tina-kg-stage">
        <canvas
          ref={canvasRef}
          className={`tina-kg-canvas ${draggingNode || panning ? "is-grabbing" : hoveredId ? "is-pointer" : ""}`}
          role="img"
          aria-label={copy.canvasAria}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onWheel={handleWheel}
        />
      </div>

      <div className="tina-kg-dock">
        <div className="tina-kg-inspector" role="status" aria-live="polite">
          <span
            className="tina-kg-orb"
            style={{ background: selectedColor }}
            aria-hidden="true"
          />
          <div className="tina-kg-inspector-body">
            <div className="tina-kg-inspector-top">
              <strong>{selectedLabel}</strong>
              <span
                className="tina-kg-badge"
                style={{
                  color: selectedColor,
                  background: hexToRgba(selectedColor, 0.1),
                  borderColor: hexToRgba(selectedColor, 0.28),
                }}
              >
                {selectedTypeLabel}
              </span>
              <span className="tina-kg-links">{copy.linksCount(selectedLinkCount)}</span>
            </div>
            <p className="tina-kg-meta">{selectedMeta}</p>
          </div>
        </div>

        <div className="tina-kg-controls">
          <div className="tina-kg-legend" aria-hidden="true">
            {copy.legend.map((item) => (
              <span key={item.type} className="tina-kg-legend-item">
                <i style={{ background: NODE_COLORS[item.type] }} />
                {item.label}
              </span>
            ))}
          </div>

          <div className="tina-kg-zoom" role="group" aria-label="Zoom controls">
            <button
              type="button"
              className="tina-kg-zbtn"
              aria-label={copy.zoomOut}
              onClick={() => stepZoom(0.84)}
            >
              −
            </button>
            <span className="tina-kg-zval" data-testid="landing-kg-zoom" style={{ fontVariantNumeric: "tabular-nums" }}>
              <SlidingNumber number={zoomPct} initiallyStable />%
            </span>
            <button
              type="button"
              className="tina-kg-zbtn"
              aria-label={copy.zoomIn}
              onClick={() => stepZoom(1.18)}
            >
              +
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
