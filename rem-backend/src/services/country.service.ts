/**
 * companies.country is free text on older accounts ("RD Congo", "BENIN", "BE"...). New accounts store the
 * ISO 3166-1 code. This reads both. Same function in the frontend: src/utils/countries.js.
 */
export const COUNTRY_CODES = (
  'CD AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA '
  + 'GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
  + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS '
  + 'MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS '
  + 'RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW '
  + 'TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ');

const compact = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');

const ALIASES: Record<string, string> = {
  cod: 'CD', rdc: 'CD', drc: 'CD', zaire: 'CD', kinshasa: 'CD', cog: 'CG', bel: 'BE', belgie: 'BE', belgium: 'BE',
  cotedivoire: 'CI', ivorycoast: 'CI', usa: 'US', etatsunis: 'US', uk: 'GB', angleterre: 'GB', england: 'GB', hollande: 'NL',
};

let names: Map<string, string> | null = null;
function lookup(): Map<string, string> {
  if (names) return names;
  names = new Map(Object.entries(ALIASES));
  for (const locale of ['fr', 'en']) {
    const display = new Intl.DisplayNames([locale], { type: 'region' });
    for (const code of COUNTRY_CODES) names.set(compact(display.of(code) || code), code);
  }
  for (const code of COUNTRY_CODES) names.set(code.toLowerCase(), code);
  return names;
}

/** ISO code of a country typed by hand, or null when unknown. "Congo" alone is ambiguous: null. */
export function countryCode(value: unknown): string | null {
  const text = compact(String(value ?? ''));
  if (!text) return null;
  if (text.includes('congo')) {
    if (text.includes('brazza')) return 'CG';
    if (/kinshasa|dem|^(rd|dr)c?(du|of|ofthe)?congo|^congo(rd|dr)c?$/.test(text)) return 'CD';
    if (/^(la|the)?(republique|republic|rep)(du|of|ofthe)congo$/.test(text)) return 'CG';
    return null;
  }
  if (/^(rdc|drc)/.test(text)) return 'CD'; // "RDC Kinshasa"
  return lookup().get(text) ?? null;
}
