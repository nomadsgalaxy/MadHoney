// Full i18n for the edge worker — bundles all 9 locales and replicates the bot's
// i18n.js t(): nested-key lookup, English fallback, {var} interpolation. Keeps
// member- and admin-facing text identical to the gateway bot across languages.
import en from './locales/en.json' with { type: 'json' };
import es from './locales/es.json' with { type: 'json' };
import fr from './locales/fr.json' with { type: 'json' };
import de from './locales/de.json' with { type: 'json' };
import ptBR from './locales/pt-BR.json' with { type: 'json' };
import it from './locales/it.json' with { type: 'json' };
import uk from './locales/uk.json' with { type: 'json' };
import sv from './locales/sv.json' with { type: 'json' };
import cs from './locales/cs.json' with { type: 'json' };

const L = { en, es, fr, de, 'pt-BR': ptBR, it, uk, sv, cs };
export const SUPPORTED = ['en', 'es', 'fr', 'de', 'pt-BR', 'it', 'uk', 'sv', 'cs'];

export function resolveLocale(locale) {
  const l = String(locale || '').trim();
  if (SUPPORTED.includes(l)) return l;
  const base = l.split('-')[0];
  return SUPPORTED.find((s) => s === base || s.split('-')[0] === base) || 'en';
}
const dig = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function t(key, locale = 'en', vars = {}) {
  const code = resolveLocale(locale);
  const str = dig(L[code], key) ?? dig(L.en, key) ?? key;
  return typeof str === 'string' ? str.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`)) : key;
}
