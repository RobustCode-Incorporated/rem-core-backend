import {
  exemptionMention, guessCountry, missingLegalFields, normalizeBelgianNumber, parseLegalSettings, parseLogo,
} from '../src/services/companyLegal.service';

const BE = {
  legal_country: 'BE', legal_name: 'Exemple SRL', legal_address: 'Rue du Test 1', legal_postal_code: '1000', legal_city: 'Bruxelles',
  legal_bce: '0123.456.749', legal_vat_number: 'BE 0123 456 749', vat_liable: true, vat_rate: '21', prices_include_vat: true,
};
const CD = {
  legal_country: 'CD', legal_name: 'Exemple SARL', legal_address: '1 av. du Test', legal_city: 'Kinshasa',
  legal_nif: 'a0000000x', legal_rccm: 'cd/kng/rccm/00-b-00000', vat_liable: true, vat_rate: 16, prices_include_vat: true,
};

describe('Identité légale', () => {
  it('contrôle le numéro d’entreprise belge', () => {
    expect(normalizeBelgianNumber('BE 0123.456.749')).toBe('0123456749');
    expect(normalizeBelgianNumber('0123.456.748')).toBeNull();
    expect(normalizeBelgianNumber('2123456749')).toBeNull();
  });

  it('normalise et accepte une entreprise belge et une entreprise congolaise', () => {
    const be = parseLegalSettings(BE), cd = parseLegalSettings(CD);
    expect(be.errors).toEqual({});
    expect(be.values).toMatchObject({ legal_bce: '0123.456.749', legal_vat_number: 'BE0123456749', vat_rate: '21.00' });
    expect(cd.errors).toEqual({});
    expect(cd.values).toMatchObject({ legal_nif: 'A0000000X', vat_rate: '16.00' });
    expect(missingLegalFields(be.values)).toEqual([]);
    expect(missingLegalFields(cd.values)).toEqual([]);
  });

  it('refuse les valeurs invalides champ par champ', () => {
    const { errors } = parseLegalSettings({
      ...BE, legal_country: 'FR', legal_bce: '1', legal_vat_number: 'x', legal_email: 'a@b', vat_rate: '121', legal_name: 'x'.repeat(201), legal_city: { a: 1 },
    });
    expect(errors).toEqual({
      legal_country: 'required', legal_bce: 'invalid', legal_vat_number: 'invalid', legal_email: 'invalid',
      vat_rate: 'invalid', legal_name: 'too_long', legal_city: 'invalid',
    });
    expect(parseLegalSettings({ ...BE, vat_liable: undefined, prices_include_vat: undefined }).errors)
      .toEqual({ vat_liable: 'required', prices_include_vat: 'required' });
  });

  it('dit ce qui manque selon le pays', () => {
    expect(missingLegalFields({})).toEqual(['legal_country', 'legal_name', 'legal_address', 'legal_city', 'vat_liable']);
    expect(missingLegalFields({ ...parseLegalSettings(CD).values, legal_nif: null, legal_rccm: null })).toEqual(['legal_nif', 'legal_rccm']);
    // A small Belgian business under the exemption has no VAT to declare.
    expect(missingLegalFields({ ...parseLegalSettings(BE).values, legal_vat_number: null, vat_liable: false })).toEqual([]);
  });

  it('justifie l’absence de TVA', () => {
    expect(exemptionMention({ legal_country: 'BE', vat_liable: false })).toContain('franchise de taxe');
    expect(exemptionMention({ legal_country: 'CD', vat_liable: false })).toContain('non assujettie');
    expect(exemptionMention({ legal_country: 'BE', vat_liable: true })).toBe('');
    expect(missingLegalFields({ legal_country: 'ZZ', vat_liable: false })).toContain('vat_exemption_mention');
  });

  it('devine le pays écrit librement à l’inscription', () => {
    expect(['Belgique', 'belgium', 'BE'].map(guessCountry)).toEqual(['BE', 'BE', 'BE']);
    expect(['RDC', 'République Démocratique du Congo', 'CD'].map(guessCountry)).toEqual(['CD', 'CD', 'CD']);
    expect(['Congo', 'Sénégal', ''].map(guessCountry)).toEqual([null, null, null]);
  });

  it('n’accepte qu’une vraie image comme logo', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
    expect(parseLogo(`data:image/png;base64,${png.toString('base64')}`)).toHaveProperty('sha256');
    expect(parseLogo(`data:image/png;base64,${Buffer.from('<script>').toString('base64')}`)).toEqual({ error: 'invalid' });
    expect(parseLogo('data:image/svg+xml;base64,PHN2Zz4=')).toEqual({ error: 'invalid' });
    expect(parseLogo('https://example.org/logo.png')).toEqual({ error: 'invalid' });
    expect(parseLogo(`data:image/png;base64,${Buffer.concat([png, Buffer.alloc(301 * 1024)]).toString('base64')}`)).toEqual({ error: 'too_large' });
  });
});
