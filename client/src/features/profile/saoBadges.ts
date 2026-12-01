export type SaoRoleBadgeId = "game_master" | "cardinal";

export interface SaoRoleBadgeMeta {
  id: SaoRoleBadgeId;
  label: string;
  title: string;
}

/**
 * Привязка SAO-бейджей строго к публичным ключам Nostr (64-hex pubkey).
 * Приватные ключи nsec НИКОГДА не хранятся в коде репозитория.
 */
const ROLE_BY_PUBKEY: Readonly<Record<string, SaoRoleBadgeMeta>> = {
  // AMIGOS — создатель Andromeda
  a5ab8352dfa9c251721c0d0a8b3f978906adf269669a34a2351ede0c6ec4bd80: {
    id: "game_master",
    label: "Game Master",
    title: "Создатель системы Andromeda",
  },
  // ГРИША — системный хранитель
  fdec2e1d4d5b1e55cb70ee1e05649e342e78ada1cdfc841f2fe964f87148b90b: {
    id: "cardinal",
    label: "Кардинал",
    title: "Системный хранитель Andromeda",
  },
};

export function getSaoRoleBadge(pubkey?: string | null): SaoRoleBadgeMeta | null {
  if (!pubkey) return null;
  const normalized = pubkey.trim().toLowerCase();
  if (normalized.length !== 64) return null;
  return ROLE_BY_PUBKEY[normalized] ?? null;
}
