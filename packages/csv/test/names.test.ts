import { describe, expect, it } from 'vitest';
import { errorFileCsv, errorFileName, isCandidate, parseFileName } from '../src/index';

const P = { message: 'MMSG', contacts: 'MDN', suffix: '_EXP' };
const KEY = 'SEG-00000001-1_30-11-2026_11111111-2222-4333-8444-555555555555';

describe('file names', () => {
  it('parses MMSG and MDN names', () => {
    expect(parseFileName(`${KEY}_MMSG_EXP.csv`, P)).toEqual({ type: 'MMSG', campaignKey: KEY });
    expect(parseFileName(`English_${KEY}_MDN_EXP.csv`, P)).toEqual({
      type: 'MDN',
      language: 'English',
      campaignKey: KEY,
    });
    expect(parseFileName(`Hindi_${KEY}_MDN_EXP.CSV`, P)).toMatchObject({ language: 'Hindi' });
  });

  it('returns null for names that mention a pattern but break it (F001)', () => {
    expect(parseFileName(`${KEY}_MMSG.csv`, P)).toBeNull();
    expect(parseFileName(`${KEY}_MDN_EXP.csv`, P)).toBeNull(); // no language
  });

  it('picks candidates and skips our own files', () => {
    expect(isCandidate(`${KEY}_MMSG_EXP.csv`, P)).toBe(true);
    expect(isCandidate(`${KEY}_MMSG_EXP.csv.end`, P)).toBe(false);
    expect(isCandidate(`${KEY}_MMSG_EXP.csv.dup-101500.end`, P)).toBe(false);
    expect(isCandidate(`${KEY}_MMSG_EXP_ERROR.csv`, P)).toBe(false);
    expect(isCandidate('notes.txt', P)).toBe(false);
    expect(isCandidate('random.csv', P)).toBe(false);
  });

  it('builds the error file', () => {
    expect(errorFileName(`${KEY}_MMSG_EXP.csv`)).toBe(`${KEY}_MMSG_EXP_ERROR.csv`);
    expect(errorFileCsv('F002', 'MOBILE')).toBe('code,reason\nF002,"A required column is missing: MOBILE"\n');
  });
});
