/** Shared workspace display-name formatting and Lucide icon matching. */
import {
  Briefcase,
  Code2,
  Compass,
  FolderKanban,
  Megaphone,
  Palette,
  ShieldCheck,
  Users,
  type LucideIcon,
} from "lucide-react";

const WORKSPACE_HASH_SUFFIX = /-[0-9a-f]{6,8}$/i;
const WORKSPACE_ACRONYMS = new Map<string, string>([
  ["tina", "TINA"],
  ["ai", "AI"],
  ["api", "API"],
  ["ml", "ML"],
  ["ui", "UI"],
  ["ux", "UX"],
  ["qa", "QA"],
  ["hr", "HR"],
  ["pr", "PR"],
  ["pm", "PM"],
  ["okrs", "OKRs"],
  ["okr", "OKR"],
  ["sdk", "SDK"],
  ["ev", "EV"],
  ["gsm", "GSM"],
]);

export function formatWorkspaceDisplay(label: string): string {
  const trimmed = label.trim();
  const stripped = trimmed.replace(WORKSPACE_HASH_SUFFIX, "");
  const base = stripped.length >= 3 ? stripped : trimmed;
  const spaced = base.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!spaced) return trimmed;
  return spaced
    .split(" ")
    .map((word) => {
      const lower = word.toLowerCase();
      const acronym = WORKSPACE_ACRONYMS.get(lower);
      if (acronym) return acronym;
      if (/[A-Z]/.test(word) && word !== word.toUpperCase()) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

export function resolveWorkspaceIcon(label: string): LucideIcon {
  const normalized = ` ${formatWorkspaceDisplay(label).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  if (/\b(dev|developer|developers|eng|engineer|engineering|tech|code|coding|infra|backend|frontend|fullstack|platform|cloud|data|ai|ml|api|sdk|core|system|systems)\b/.test(normalized)) {
    return Code2;
  }
  if (/\b(design|designer|ui|ux|creative|brand|art|studio)\b/.test(normalized)) {
    return Palette;
  }
  if (/\b(product|roadmap|strategy|plan|planning|growth|pm)\b/.test(normalized)) {
    return Compass;
  }
  if (/\b(sales|biz|business|revenue|deal|deals|finance|legal|exec|admin|client|clients|customer|customers)\b/.test(normalized)) {
    return Briefcase;
  }
  if (/\b(marketing|mkt|content|social|pr|comms|media|launch)\b/.test(normalized)) {
    return Megaphone;
  }
  if (/\b(sec|security|trust|compliance|qa|audit|risk|privacy)\b/.test(normalized)) {
    return ShieldCheck;
  }
  if (/\b(team|hr|people|ops|guild|community|meeting|meetings)\b/.test(normalized)) {
    return Users;
  }
  return FolderKanban;
}
