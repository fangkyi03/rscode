import { isData } from './types.ts'

export type SpinnerVerbs = { mode: 'append' | 'replace'; verbs: string[] }
export const transcriptPixels = (value: unknown) => value === 'narrow' ? 768 : value === 'medium' ? 960 : 1280

export function spinnerVerbs(value: unknown): SpinnerVerbs | undefined {
  if (!isData(value) || !Array.isArray(value.verbs)) return
  const verbs = [...new Set(value.verbs.slice(0, 100).flatMap(v =>
    typeof v === 'string' && v.trim() && v.length <= 50 && !/[\x00-\x1f\x7f]/.test(v) ? [v.trim()] : []))]
  if (verbs.length) return { mode: value.mode === 'replace' ? 'replace' : 'append', verbs }
}
