// VERIFIED: File offsets to chunk ranges. A file maps fixed-size slots to extents of immutable blobs, so an overwrite replaces
// only the slots it touches and copyFile shares blobs between inodes.
import type { Inode } from './engine.ts';

/** One logical range of a slot, served by `length` bytes of blob `name` starting at `offset`. */
export interface Extent {
  at: number;
  offset: number;
  name: string;
  length: number;
}
/** A full slot is one immutable blob. Patched slots contain ordered, disjoint ranges. */
export type Slot =
  | { name: string; length: number; parts?: undefined }
  | { name?: undefined; length: number; parts: Extent[] };

export function parts(slot: Slot | undefined): Extent[] {
  if (!slot) return [];
  if (slot.parts) return slot.parts;
  return [{ at: 0, offset: 0, name: slot.name, length: slot.length }];
}

export function clip(p: Extent, start: number, end: number): Extent | undefined {
  const at = Math.max(p.at, start);
  const length = Math.min(end, p.at + p.length) - at;
  if (length > 0)
    return { at, length, offset: p.offset + at - p.at, name: p.name };
}

export function slotOf(ranges: Extent[]): Slot | undefined {
  if (!ranges.length) return undefined;
  const last = ranges[ranges.length - 1];
  const length = last.at + last.length;
  return ranges.length === 1 && !last.at && !last.offset
    ? { name: last.name, length }
    : { length, parts: ranges };
}

export function* blobNames(
  n: Pick<Inode, 'blocks'>,
  first = 0,
  last = Infinity,
): Generator<string> {
  if (last - first < 128) {
    for (let slot = first; slot <= last; slot++)
      for (const p of parts(n.blocks[slot])) yield p.name;
    return;
  }
  for (const [slot, ref] of Object.entries(n.blocks))
    if (+slot >= first && +slot <= last)
      for (const p of parts(ref)) yield p.name;
}

export function validSlot(slot: Slot, prefix: string, chunk: number): boolean {
  if (
    !slot ||
    !Number.isSafeInteger(slot.length) ||
    slot.length < 1 ||
    slot.length > chunk
  )
    return false;
  if (
    slot.parts !== undefined &&
    (!Array.isArray(slot.parts) ||
      !slot.parts.length ||
      slot.name !== undefined)
  )
    return false;
  let end = 0;
  for (const p of parts(slot)) {
    if (
      !p ||
      typeof p.name !== 'string' ||
      !p.name.startsWith(prefix) ||
      !Number.isSafeInteger(p.at) ||
      p.at < end ||
      !Number.isSafeInteger(p.offset) ||
      p.offset < 0 ||
      !Number.isSafeInteger(p.length) ||
      p.length < 1 ||
      p.offset + p.length > chunk ||
      p.at + p.length > slot.length
    )
      return false;
    end = p.at + p.length;
  }
  return end === slot.length;
}
