import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** 合并 Tailwind 类名（与 shadcn 的 cn 行为一致） */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
