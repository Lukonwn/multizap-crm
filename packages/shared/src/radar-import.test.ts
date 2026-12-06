import { describe, expect, it } from 'vitest';
import { parseMoneyToCents, parseRadarImport, titleFromUrl } from './radar-import';

describe('parseMoneyToCents', () => {
  it('formatos brasileiros', () => {
    expect(parseMoneyToCents('R$ 89,90')).toBe(8990);
    expect(parseMoneyToCents('1.299,00')).toBe(129900);
    expect(parseMoneyToCents('1.299')).toBe(129900);
    expect(parseMoneyToCents('89.90')).toBe(8990);
    expect(parseMoneyToCents('150')).toBe(15000);
    expect(parseMoneyToCents('abc')).toBeNull();
    expect(parseMoneyToCents('0')).toBeNull();
  });
});

describe('parseRadarImport', () => {
  it('reconhece campos em qualquer ordem', () => {
    const [r] = parseRadarImport(
      'Perfume Teste 100ml | R$ 80,00 | 100,00 | https://produto.mercadolivre.com.br/MLB-123-x | https://meli.la/2S9TWdD',
    );
    expect(r).toMatchObject({
      ok: true,
      title: 'Perfume Teste 100ml',
      priceCents: 8000,
      previousPriceCents: 10000,
      affiliateUrl: 'https://meli.la/2S9TWdD',
      url: 'https://produto.mercadolivre.com.br/MLB-123-x',
    });
  });
  it('deduz nome do endereço e avisa; sem preço é recusada', () => {
    const [a, b] = parseRadarImport(
      'https://produto.mercadolivre.com.br/MLB-123456-perfume-bom-100ml-_JM 59,90\nPerfume https://meli.la/abc',
    );
    expect(a!.title).toBe('Perfume bom 100ml');
    expect(a!.titleGuessed).toBe(true);
    expect(a!.ok).toBe(true);
    expect(b!.ok).toBe(false);
    expect(b!.problems).toContain('Falta o preço atual.');
  });
  it('só link de afiliado vale como link do anúncio; ignora vazias e comentários', () => {
    const rows = parseRadarImport('\n# nota\nPerfume X;70;https://meli.la/zzz\n');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ok: true,
      url: 'https://meli.la/zzz',
      affiliateUrl: 'https://meli.la/zzz',
    });
  });
  it('titleFromUrl sem trecho descritivo devolve null', () => {
    expect(titleFromUrl('https://meli.la/abc')).toBeNull();
  });

  it('reconhece a imagem pelo endereço e não a confunde com o link do anúncio', () => {
    const [r] = parseRadarImport(
      'Perfume X 70 100 https://http2.mlstatic.com/D_NQ_1.jpg https://meli.la/a https://produto.mercadolivre.com.br/MLB-1-x',
    );
    expect(r).toMatchObject({
      ok: true,
      imageUrl: 'https://http2.mlstatic.com/D_NQ_1.jpg',
      affiliateUrl: 'https://meli.la/a',
      url: 'https://produto.mercadolivre.com.br/MLB-1-x',
    });
  });
});
