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
  | "puzzle"
  | "memory";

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
  memory: (
    <>
      <path d="M4.22222 21.9948V18.4451C4.22222 17.1737 3.88927 16.5128 3.23482 15.4078C2.4503 14.0833 2 12.5375 2 10.8866C2 5.97866 5.97969 2 10.8889 2C15.7981 2 19.7778 5.97866 19.7778 10.8866C19.7778 11.4663 19.7778 11.7562 19.802 11.9187C19.8598 12.3072 20.0411 12.6414 20.2194 12.9873L22 16.4407L20.6006 17.1402C20.195 17.3429 19.9923 17.4443 19.851 17.6314C19.7097 17.8184 19.67 18.0296 19.5904 18.4519L19.5826 18.4931C19.4004 19.4606 19.1993 20.5286 18.6329 21.2024C18.4329 21.4403 18.1853 21.6336 17.9059 21.7699C17.4447 21.9948 16.8777 21.9948 15.7437 21.9948C15.219 21.9948 14.6928 22.0069 14.1682 21.9942C12.9247 21.9639 12 20.9184 12 19.7044" />
      <path d="M14.388 10.5315C13.9617 10.5315 13.5729 10.3702 13.2784 10.1048M14.388 10.5315C14.388 11.6774 13.7241 12.7658 12.4461 12.7658C11.1681 12.7658 10.5043 13.8541 10.5043 15M14.388 10.5315C16.5373 10.5315 16.5373 7.18017 14.388 7.18017C14.1927 7.18017 14.0053 7.21403 13.8312 7.27624C13.9362 4.77819 10.3349 4.1 9.51923 6.44018M10.5043 8.29729C10.5043 7.52323 10.1133 6.8411 9.51923 6.44018M9.51923 6.44018C7.66742 5.19034 5.19883 7.4331 6.37324 9.43277C4.40226 9.72827 4.61299 12.7658 6.6205 12.7658C7.18344 12.7658 7.68111 12.4844 7.98234 12.0538" />
    </>
  ),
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
