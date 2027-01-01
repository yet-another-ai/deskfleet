import { type WireTrayIcon } from "../core/NshRuntimeTypes";

export interface WireMenuItem {
  kind: string;
  id?: number;
  label?: string;
  enabled?: boolean;
  checked?: boolean;
  shortcut?: string;
  role?: string;
  destructive?: boolean;
  icon?: WireTrayIcon;
  items?: WireMenuItem[];
}

export function splitMenuGroups(items: WireMenuItem[]): WireMenuItem[][] {
  const groups: WireMenuItem[][] = [];
  let current: WireMenuItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "separator") {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
    } else {
      current.push(item);
    }
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

const DESKTOP_MENU_MIN_WIDTH_VP = 192;
const DESKTOP_MENU_MAX_WIDTH_VP = 340;

function estimateTextWidthVp(text: string, asciiStep: number, wideStep: number): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    width += text.charCodeAt(i) <= 0x7f ? asciiStep : wideStep;
  }
  return width;
}

export function estimateDesktopMenuWidth(items: WireMenuItem[]): number {
  let maxWidth = DESKTOP_MENU_MIN_WIDTH_VP;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "separator") {
      continue;
    }
    let rowWidth = 32;
    if (item.checked !== undefined) {
      rowWidth += 22;
    }
    if (item.icon !== undefined) {
      rowWidth += 24;
    }
    if (item.label !== undefined && item.label.length > 0) {
      rowWidth += estimateTextWidthVp(item.label, 8.2, 15.0);
    }
    if (item.shortcut !== undefined && item.shortcut.length > 0) {
      rowWidth += 16 + estimateTextWidthVp(item.shortcut, 7.2, 13.0);
    }
    if (item.kind === "submenu") {
      rowWidth += 24;
    }
    if (rowWidth > maxWidth) {
      maxWidth = rowWidth;
    }
  }
  return Math.min(DESKTOP_MENU_MAX_WIDTH_VP, Math.ceil(maxWidth));
}

const FNV_OFFSET_64: bigint = BigInt("0xcbf29ce484222325");
const FNV_PRIME_64: bigint = BigInt("0x00000100000001b3");
const MASK_64: bigint = BigInt("0xffffffffffffffff");

// 64-bit FNV-1a hex digest; matches `nsh_core::desktop::DisplayId::from_name` for ASCII names.
export function fnv1a64Hex(input: string): string {
  let hash: bigint = FNV_OFFSET_64;
  for (let i = 0; i < input.length; i++) {
    hash = hash ^ BigInt(input.charCodeAt(i) & 0xff);
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash.toString(16).padStart(16, "0");
}
