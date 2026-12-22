"use client";
import {
  ArrowLeft,
  ArrowUp,
  BarChart3,
  BookOpen,
  Calendar,
  CalendarCheck,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Folder,
  GitBranch,
  Globe,
  Hash,
  House,
  Info,
  KeyRound,
  Layers,
  Link2,
  List,
  ListChecks,
  ListFilter,
  ListTodo,
  LogOut,
  Maximize2,
  Menu,
  Mic,
  Minimize2,
  MonitorPlay,
  Moon,
  MoonStar,
  Network,
  PanelLeft,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  Puzzle,
  Radio,
  RotateCcw,
  RotateCw,
  Search,
  Settings,
  Share2,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquareCheck,
  SquareTerminal,
  Star,
  Sun,
  Trash2,
  TriangleAlert,
  Upload,
  UserRound,
  Users,
  Video,
  Volume2,
  VolumeX,
  WandSparkles,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { isValidElement, type ReactElement } from "react";

export type WebIconName =
  | "home"
  | "tinaAsk"
  | "video"
  | "tasks"
  | "skills"
  | "settings"
  | "search"
  | "capture"
  | "chevronDown"
  | "chevronRight"
  | "sidebar"
  | "panelRight"
  | "plus"
  | "close"
  | "mic"
  | "sendUp"
  | "layers"
  | "calendar"
  | "broadcast"
  | "calendarCheck"
  | "listChecks"
  | "sparkleSmall"
  | "terminal"
  | "logout"
  | "menu"
  | "link"
  | "arrowLeft"
  | "clock"
  | "trash"
  | "play"
  | "stop"
  | "refresh"
  | "check"
  | "users"
  | "cpu"
  | "key"
  | "github"
  | "user"
  | "sun"
  | "moon"
  | "chart"
  | "shield"
  | "copy"
  | "globe"
  | "globeSearch"
  | "fileText"
  | "list"
  | "moreHorizontal"
  | "filter"
  | "edit"
  | "share"
  | "zap"
  | "info"
  | "eye"
  | "eyeOff"
  | "externalLink"
  | "alertTriangle"
  | "pause"
  | "rotateCcw"
  | "rotateCw"
  | "download"
  | "star"
  | "checkSquare"
  | "maximize"
  | "minimize"
  | "chevronUp"
  | "volume"
  | "volumeX"
  | "hash"
  | "sliders"
  | "bookOpen"
  | "folder"
  | "upload"
  | "gitBranch"
  | "network"
  | "puzzle";

const ICONS: Record<WebIconName, ReactElement | LucideIcon> = {
  home: House,
  tinaAsk: MoonStar,
  video: Video,
  tasks: ListTodo,
  skills: WandSparkles,
  settings: Settings,
  search: Search,
  capture: MonitorPlay,
  chevronDown: ChevronDown,
  chevronRight: ChevronRight,
  sidebar: PanelLeft,
  panelRight: PanelRight,
  plus: Plus,
  close: X,
  mic: Mic,
  sendUp: ArrowUp,
  layers: Layers,
  calendar: Calendar,
  broadcast: Radio,
  calendarCheck: CalendarCheck,
  listChecks: ListChecks,
  sparkleSmall: Sparkles,
  terminal: SquareTerminal,
  logout: LogOut,
  menu: Menu,
  link: Link2,
  arrowLeft: ArrowLeft,
  clock: Clock,
  trash: Trash2,
  play: Play,
  stop: Square,
  refresh: RotateCw,
  check: Check,
  users: Users,
  cpu: Cpu,
  key: KeyRound,
  // GitHub brand mark kept as inline SVG (Lucide deprecated brand icons).
  github: (
    <path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
  ),
  user: UserRound,
  sun: Sun,
  moon: Moon,
  chart: BarChart3,
  shield: Shield,
  copy: Copy,
  globe: Globe,
  globeSearch: (
    <>
      <path d="M21.5 12a9.5 9.5 0 1 0-9.5 9.5" />
      <path d="M19.6 6.2c-1 .2-2.1.7-2.8 1.8-1.1 1.6-2.4 1.9-3.6 1.2-1.2-.8-.3-2.4-1.7-3.3-1-.6-1.7-1.9-.9-3.2" />
      <path d="M2.6 11.2c.9.7 2 1.1 3.2 1.1 2.2 0 2.7.5 2.7 2.2 0 1.5.2 2.2.6 3.4.3.9.1 1.8-.5 2.6" />
      <circle cx="16.8" cy="16.8" r="3.7" />
      <path d="m19.5 19.5 2.3 2.3" />
    </>
  ),
  fileText: FileText,
  list: List,
  moreHorizontal: Ellipsis,
  filter: ListFilter,
  edit: Pencil,
  share: Share2,
  zap: Zap,
  info: Info,
  eye: Eye,
  eyeOff: EyeOff,
  externalLink: ExternalLink,
  alertTriangle: TriangleAlert,
  pause: Pause,
  rotateCcw: RotateCcw,
  rotateCw: RotateCw,
  download: Download,
  star: Star,
  checkSquare: SquareCheck,
  maximize: Maximize2,
  minimize: Minimize2,
  chevronUp: ChevronUp,
  volume: Volume2,
  volumeX: VolumeX,
  hash: Hash,
  sliders: SlidersHorizontal,
  bookOpen: BookOpen,
  folder: Folder,
  upload: Upload,
  gitBranch: GitBranch,
  network: Network,
  puzzle: Puzzle,
};

export function WebIcon({
  name,
  size = 16,
  strokeWidth = 1.65,
  className = "",
}: {
  name: WebIconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const icon = ICONS[name];
  if (!isValidElement(icon)) {
    const Icon = icon;
    return <Icon size={size} strokeWidth={strokeWidth} className={className} aria-hidden="true" />;
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {icon}
    </svg>
  );
}
