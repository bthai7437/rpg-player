// Types for link-signal.mjs (used by the tests).
export interface RoomStore {
  create(room: string, offer: string, expires: number, now: number): Promise<boolean>;
  takeOffer(room: string, now: number): Promise<string | null>;
  putAnswer(room: string, answer: string, now: number): Promise<boolean>;
  takeAnswer(room: string, now: number): Promise<string | null | undefined>;
  remove(room: string): Promise<void>;
}
export const ROOM_TTL_MS: number;
export function memoryStore(): RoomStore;
export function d1Store(db: unknown): RoomStore;
export function handleLink(request: Request, store: RoomStore | null, env?: Record<string, string>, now?: number): Promise<Response>;
