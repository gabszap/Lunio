import { useSyncExternalStore } from 'react';
import { EN } from './i18n.en';

/**
 * i18n leve. O texto-fonte (português) é a chave: `t('Criar sala')`. Em inglês procura em `i18n.en.ts`;
 * se não houver tradução, mostra o próprio português (nunca quebra a tela). Variáveis: `t('Faltam {n} min', { n: 3 })`.
 * O teste `i18n.test.ts` falha se algum `t('…')` do código não tiver tradução em inglês.
 */

export type Lang = 'pt' | 'en';
export const LANGS: Array<{ code: Lang; label: string }> = [
  { code: 'pt', label: 'Português' },
  { code: 'en', label: 'English' },
];

const STORAGE_KEY = 'lunio_lang';

function detect(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'pt' || saved === 'en') return saved;
  } catch {
    // sem localStorage
  }
  const nav = typeof navigator !== 'undefined' ? navigator.language || '' : '';
  return nav.toLowerCase().startsWith('pt') ? 'pt' : 'en';
}

let current: Lang = detect();
const listeners = new Set<() => void>();

function apply(lang: Lang) {
  if (typeof document !== 'undefined') document.documentElement.lang = lang === 'pt' ? 'pt-BR' : 'en';
}
apply(current);

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang) {
  if (lang === current) return;
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // ok: vale só até recarregar
  }
  apply(lang);
  for (const l of listeners) l();
}

/** Re-renderiza o componente quando o idioma muda (a troca é feita na Home). */
export function useLang(): Lang {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
    () => current
  );
}

export function translate(lang: Lang, text: string, vars?: Record<string, string | number>): string {
  let out = lang === 'en' ? EN[text] ?? text : text;
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
  return out;
}

/** Marca um texto traduzível definido fora de um componente (constante de módulo); quem exibe chama `t(valor)`. */
export const msg = (text: string) => text;

export function t(text: string, vars?: Record<string, string | number>): string {
  return translate(current, text, vars);
}

/** Mensagens que o servidor devolve por código (`{ error, code }`): traduzidas aqui; o texto do servidor é o plano B. */
const API_ERRORS: Record<string, string> = {
  bad_request: msg('Pedido inválido.'),
  unauthorized: msg('Sessão ausente ou expirada. Recarregue a página.'),
  link_expired: msg('Esse vídeo já saiu da sala. Peça para o Host tocar de novo.'),
  forbidden: msg('Você não tem permissão para isso.'),
  rate_limited: msg('Muitos pedidos. Tente de novo em instantes.'),
  busy: msg('O servidor está ocupado. Tente de novo em instantes.'),
  upstream_rate_limited: msg('O servidor de vídeo pediu para esperar um pouco. Tente a legenda de novo em instantes.'),
  url_blocked: msg('Esse endereço não pode ser acessado pelo servidor.'),
  upstream_failed: msg('Não foi possível acessar o vídeo de origem.'),
  catalog_unavailable: msg('O catálogo está fora do ar no momento.'),
  too_large: msg('Arquivo grande demais.'),
  quota_exceeded: msg('O servidor não tem mais espaço para envios.'),
  file_over_quota: msg('Esse arquivo é maior que o limite total de envios do servidor.'),
  upload_in_progress: msg('Já existe um envio em andamento nesta sala.'),
  not_host: msg('Só o Host da sala pode enviar arquivos.'),
  screenshare_disabled: msg('A transmissão de tela está desligada neste servidor.'),
  no_screen: msg('Não há transmissão de tela nesta sala.'),
  screen_not_live: msg('A transmissão ainda não começou.'),
  // Erros do WebSocket da sala (mesma frase do servidor, traduzida aqui)
  screen_disabled: msg('A transmissão de tela está desligada neste servidor.'),
  screen_active: msg('Já existe uma transmissão nesta sala.'),
  screen_busy: msg('Há transmissões demais no momento. Tente de novo em instantes.'),
  screen_bad_quality: msg('Qualidade de transmissão inválida.'),
  screen_bad_capture: msg('Identificador de captura inválido.'),
  internal: msg('Erro inesperado no servidor.'),
};

export function apiErrorMessage(code: string | undefined, fallback?: string): string {
  const known = code ? API_ERRORS[code] : undefined;
  return known ? t(known) : fallback || t('Erro inesperado no servidor.');
}
