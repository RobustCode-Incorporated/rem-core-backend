import { COUNTRY_CODES, countryCode } from '../src/services/country.service';
import { guessCountry } from '../src/services/companyLegal.service';

describe('countryCode', () => {
  it.each([
    'CD', 'cd', 'COD', 'RDC', 'R.D.C.', 'rd congo', 'RD Congo', 'DRC', 'DR Congo', 'D.R. Congo', 'Congo RDC', 'Congo-Kinshasa', 'Congo (Kinshasa)',
    'République démocratique du Congo', 'Republique Democratique du Congo', 'Rép. Dém. du Congo', 'Democratic Republic of the Congo', 'RDC Kinshasa', ' Zaïre ',
  ])('%s = RDC', (text) => expect(countryCode(text)).toBe('CD'));

  it.each(['Congo-Brazzaville', 'Congo Brazzaville', 'République du Congo', 'Republic of the Congo', 'CG', 'Rép. du Congo'])(
    '%s n’est pas la RDC', (text) => expect(countryCode(text)).toBe('CG'));

  it.each([['Belgique', 'BE'], ['België', 'BE'], ['BENIN', 'BJ'], ['Bénin', 'BJ'], ["Côte d'Ivoire", 'CI'], ['Suisse', 'CH'], ['France', 'FR'], ['Sénégal', 'SN']])(
    '%s = %s', (text, code) => expect(countryCode(text)).toBe(code));

  it.each(['Congo', '', null, undefined, 'Atlantide', 42])('%s : inconnu ou ambigu', (text) => expect(countryCode(text)).toBeNull());

  it('la RDC est proposée en premier et la liste n’a pas de doublon', () => {
    expect(COUNTRY_CODES[0]).toBe('CD');
    expect(new Set(COUNTRY_CODES).size).toBe(COUNTRY_CODES.length);
  });

  it('seules la RDC et la Belgique ont un formulaire légal propre', () => {
    expect(['RD Congo', 'Belgique', 'Congo-Brazzaville', 'France'].map(guessCountry)).toEqual(['CD', 'BE', null, null]);
  });
});
