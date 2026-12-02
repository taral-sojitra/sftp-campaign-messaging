import { describe, expect, it } from 'vitest';
import {
  ChunkStatus,
  MessageStatus as S,
  STOP_SLOT,
  canApply,
  finalCountSlot,
  reportStatus,
} from '../src/status';

describe('message status transitions', () => {
  it('never moves a status backwards', () => {
    expect(canApply(S.SENT, S.DELIVERED)).toBe(false);
    expect(canApply(S.FAILED, S.DELIVERED)).toBe(false);
    expect(canApply(S.DELIVERED, S.READ)).toBe(false);
  });

  it('lets a DLR land before the Sender saved SUBMITTED', () => {
    expect(canApply(S.DELIVERED, S.QUEUED)).toBe(true);
    expect(canApply(S.READ, S.QUEUED)).toBe(true);
  });

  it('lets SUBMITTED replace SUBMIT_UNKNOWN after a slow response', () => {
    expect(canApply(S.SUBMITTED, S.SUBMIT_UNKNOWN)).toBe(true);
    expect(canApply(S.SUBMIT_UNKNOWN, S.SUBMITTED)).toBe(false);
  });
});

describe('report status', () => {
  it('derives STOP and REJECTED from the chunk', () => {
    expect(reportStatus(S.QUEUED, ChunkStatus.STOPPED)).toBe('STOP');
    expect(reportStatus(S.QUEUED, ChunkStatus.REJECTED)).toBe('REJECTED');
    expect(finalCountSlot(S.QUEUED, ChunkStatus.STOPPED)).toBe(STOP_SLOT);
  });

  it("shows SUBMIT_UNKNOWN as SUBMITTED, today's value for no DLR", () => {
    expect(reportStatus(S.SUBMIT_UNKNOWN, ChunkStatus.DONE)).toBe('SUBMITTED');
    expect(reportStatus(S.DELIVERED, ChunkStatus.DONE)).toBe('DELIVERED');
  });
});
